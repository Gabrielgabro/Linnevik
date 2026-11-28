/**
 * E-postlänksinloggning för kunder — den mekanism migrationsplanen beskriver
 * som ersättning för Shopifys kundinloggning ("signed, single-use, expiring
 * email magic links").
 *
 * Detta är nu den enda aktiva kundinloggningen. Sessionen som skapas här läses
 * av customerAccount.ts och de skyddade kontosidorna.
 *
 * ---------------------------------------------------------------------------
 * VARFÖR LÄNKEN INTE LOGGAR IN VID FÖRSTA HÄMTNINGEN (GET)
 *
 * E-postsäkerhetsfilter — Microsoft Defender for Office 365 (Safe Links) är
 * det som spelar roll här, eftersom kunderna till stor del sitter på
 * Microsoft 365 — hämtar länkar i inkommande mejl automatiskt för att
 * kontrollera dem innan mottagaren ser mejlet. Det är en GET, inte ett klick.
 * En engångstoken som löstes in vid GET skulle alltså vara förbrukad av
 * filtret innan människan bakom inkorgen någonsin hann klicka, och mötas av
 * "länken är redan använd".
 *
 * Lösningen är att GET aldrig konsumerar. Länken går till en sida som visar en
 * knapp; själva inlösen sker först vid ett explicit klick, som skickar ett
 * POST-anrop. Säkerhetsfilter kör inte JavaScript och skickar inte formulär —
 * de ser bara en vanlig sida.
 *
 * Som ett andra skyddslager är även konsumtionen (claimMagicLinkToken)
 * idempotent inom ett kort fönster: skickas samma POST två gånger — en
 * nätverksretry, ett dubbelklick — ger den andra samma session i stället för
 * ett fel. Det gäller bara samma webbläsare. Den skickar med ett slumptal som
 * den själv har skapat, och bara det slumptalet släpps igenom en andra gång.
 * En annan webbläsare med samma länk har inte slumptalet och får "redan
 * använd": länken kan användas en gång (§12.1).
 * ---------------------------------------------------------------------------
 */

import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { getDb } from '@/lib/db';
import { mailConfigured, sendEmail } from '@/lib/mailer';
import { magicLinkEmail } from '@/lib/emailTemplates';
import { checkRateLimit } from '@/lib/rateLimit';

const TOKEN_TTL_MINUTES = 15;
const REPLAY_WINDOW_MINUTES = 2;

// Generöst nog för en kund som letar upp mejlet i skräpposten och ber om ett
// nytt, snålt nog för att en skriptad förfrågan inte kan bombardera en
// inkorg. Two separate limits: en adress kan inte begäras sönder, och en
// enda avsändar-IP kan inte begära länkar till många adresser i följd.
const MAX_PER_EMAIL_WINDOW = 5;
const MAX_PER_IP_WINDOW = 20;
const RATE_LIMIT_WINDOW_MINUTES = 15;

const SITE = process.env.NEXT_PUBLIC_SITE_URL ?? 'https://linnevik.se';

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

// Samma pragmatiska mönster som resten av kodbasen (login/actions.ts): inte en
// fullständig RFC 5322-validering, bara tillräckligt för att avvisa uppenbart
// trasig indata innan den når databasen.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isPlausibleEmail(email: string): boolean {
  return EMAIL_PATTERN.test(email) && email.length <= 254;
}

function hashToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

/** URL-säker slumpad token. 32 byte — samma styrka som Stripes webhook-hemligheter. */
function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Begär en inloggningslänk. Svarar alltid likadant till anroparen oavsett
 * utfall — se api/auth/magic-link/route.ts — så att svaret aldrig avslöjar om
 * en adress finns som kund eller om den just blivit ratbegränsad. Det som
 * skiljer utfallen syns bara i loggen.
 *
 * Skapar inte ett kundkonto. Det här är inloggning, inte registrering —
 * registreringen samlar in företagsuppgifter enligt B2B-kraven i planen och
 * hör hemma i handleRegister, inte här.
 */
export async function requestMagicLink(input: {
  email: string;
  locale: string;
  ip: string | null;
  userAgent: string | null;
}): Promise<boolean> {
  const email = normalizeEmail(input.email);
  if (!isPlausibleEmail(email)) return false;

  try {
    // Atomic buckets prevent a burst of parallel requests from all observing
    // the same pre-insert token count and slipping through together.
    const [emailLimit, ipLimit] = await Promise.all([
      checkRateLimit({
        scope: 'magic_link_email',
        identity: email,
        limit: MAX_PER_EMAIL_WINDOW,
        windowSeconds: RATE_LIMIT_WINDOW_MINUTES * 60,
      }),
      input.ip
        ? checkRateLimit({
            scope: 'magic_link_ip',
            identity: input.ip,
            limit: MAX_PER_IP_WINDOW,
            windowSeconds: RATE_LIMIT_WINDOW_MINUTES * 60,
          })
        : Promise.resolve({ allowed: true, remaining: MAX_PER_IP_WINDOW, retryAfterSeconds: 0 }),
    ]);
    if (!emailLimit.allowed || !ipLimit.allowed) {
      console.warn('[magicLink] Ratbegränsad förfrågan för', email);
      return false;
    }

    const db = getDb();
    const customer = await db.execute(sql`
      select id from customers where lower(email) = ${email} and status = 'active' limit 1
    `);
    const row = customer.rows[0] as { id: number } | undefined;
    if (!row) {
      // Inget aktivt webbkonto med den adressen. Ett inaktivt konto kan inte
      // logga in (§11.9). Svarar tyst — se funktionskommentaren.
      return false;
    }

    const rawToken = generateToken();
    await db.execute(sql`
      insert into customer_login_tokens (
        customer_id, token_hash, email, requested_ip, user_agent, expires_at
      ) values (
        ${row.id}, ${hashToken(rawToken)}, ${email}, ${input.ip}, ${input.userAgent},
        now() + make_interval(mins => ${TOKEN_TTL_MINUTES})
      )
    `);

    if (!mailConfigured()) {
      console.warn('[magicLink] SMTP är inte konfigurerat — ingen länk skickad till', email);
      return false;
    }

    const url = `${SITE}/${input.locale}/login/verify?token=${encodeURIComponent(rawToken)}`;
    const message = magicLinkEmail(url);
    const result = await sendEmail({ to: email, subject: message.subject, html: message.html });
    if (!result.success) {
      console.error('[magicLink] Kunde inte skicka länken till', email, result.error);
    }
    return result.success;
  } catch (error) {
    // Precis som orderEmails.ts: anropet får aldrig fälla den som väntar på
    // det generiska svaret. Felet stannar i loggen.
    console.error('[magicLink] requestMagicLink misslyckades:', error);
    return false;
  }
}

export type ClaimResult =
  | { status: 'ok'; customerId: number }
  | { status: 'invalid' }
  | { status: 'expired' };

/**
 * Löser in en token. Atomär: `UPDATE ... WHERE consumed_at IS NULL RETURNING`
 * gör att två samtidiga anrop mot samma token inte båda kan lyckas — den
 * andra ser att raden redan är låst och faller igenom till
 * replay-fönstret nedan i stället för att skapa en andra session.
 *
 * `browserNonce` är webbläsarens eget slumptal (se filkommentaren). Utan ett
 * finns inget replay-fönster alls.
 */
export async function claimMagicLinkToken(rawToken: string, browserNonce?: string | null): Promise<ClaimResult> {
  if (!rawToken || rawToken.length > 512) return { status: 'invalid' };
  const hash = hashToken(rawToken);
  const browser =
    typeof browserNonce === 'string' && browserNonce.length >= 16 && browserNonce.length <= 200
      ? hashToken(browserNonce)
      : null;
  const db = getDb();

  // Ett konto som har gjorts inaktivt efter att länken skickades kan inte
  // lösa in den (§11.9). Länken räknas då som ogiltig.
  const claimed = await db.execute(sql`
    update customer_login_tokens t
    set consumed_at = now(), consumed_by = ${browser}
    from customers c
    where t.token_hash = ${hash} and t.consumed_at is null and t.expires_at > now()
      and c.id = t.customer_id and c.status = 'active'
    returning t.customer_id
  `);
  const claimedRow = claimed.rows[0] as { customer_id: number } | undefined;
  if (claimedRow) {
    return { status: 'ok', customerId: Number(claimedRow.customer_id) };
  }

  // Redan förbrukad — men om det var alldeles nyss, av samma webbläsare,
  // svara som om det lyckades. Se filkommentaren om varför: ett dubbelt POST
  // ska inte visa ett felmeddelande för en kund som redan är inloggad.
  const recent = browser === null ? { rows: [] } : await db.execute(sql`
    select t.customer_id from customer_login_tokens t
    join customers c on c.id = t.customer_id and c.status = 'active'
    where t.token_hash = ${hash}
      and t.consumed_by = ${browser}
      and t.consumed_at is not null
      and t.consumed_at > now() - make_interval(mins => ${REPLAY_WINDOW_MINUTES})
    limit 1
  `);
  const recentRow = recent.rows[0] as { customer_id: number } | undefined;
  if (recentRow) {
    return { status: 'ok', customerId: Number(recentRow.customer_id) };
  }

  const existing = await db.execute(sql`
    select t.expires_at from customer_login_tokens t
    join customers c on c.id = t.customer_id and c.status = 'active'
    where t.token_hash = ${hash} limit 1
  `);
  if (existing.rows.length === 0) return { status: 'invalid' };
  return { status: 'expired' };
}
