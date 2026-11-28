/**
 * Ordrarnas databasskikt. Skilt från kassan i api/checkout därför att både
 * kassan och webhooken skriver här, och adminvyn läser.
 */

import { and, asc, desc, eq, ilike, inArray, notInArray, or, sql } from 'drizzle-orm';
import type { OrderSearch } from '@/lib/orderSearch';
import { getDb } from '@/lib/db';
import {
  fulfillments,
  customers,
  orderEvents,
  orderItems,
  orders,
  refunds,
  type FulfillmentRow,
  type OrderEventRow,
  type OrderItemRow,
  type OrderRow,
  type RefundRow,
} from '@/lib/db/schema';
import type { PricedLine } from '@/lib/pricing';
import { FALLBACK_PRICING_VERSION } from '@/lib/commerceConfig';
import { currentPricingVersion } from '@/lib/pricingConfigDb';
import { orderTotals } from '@/lib/vat';
import { upsertCustomerFromCheckout } from '@/lib/commerceOperations';
import { stripeTestMode } from '@/lib/stripe';
import { releaseOrderStock, reserveOrderStockStrict } from '@/lib/inventoryDb';
import { amountDrifted } from '@/lib/orderChecks';
import { raiseAlert } from '@/lib/opsAlerts';
import { voidInvoiceForOrder } from '@/lib/invoicesDb';

export type OrderWithItems = OrderRow & { items: OrderItemRow[] };

/**
 * The cart version already carries an attempt paid for the *other* way.
 *
 * Only one order may exist per cart version, so the two checkout routes race
 * for it whenever a buyer starts both. The loser must stop rather than adopt
 * the winner's order — see the note in `createPendingOrder`.
 */
export class PaymentMethodConflictError extends Error {
  constructor(public readonly existingMethod: string) {
    super(`This cart already has a ${existingMethod} checkout in progress.`);
    this.name = 'PaymentMethodConflictError';
  }
}

/** Orderrad med hur mycket av den som redan gått ut genom dörren. */
export type OrderItemProgress = OrderItemRow & {
  fulfilledQuantity: number;
  remainingQuantity: number;
  /** Antal som redan returnerats. */
  returnedQuantity: number;
  /** Vad som går att returnera nu: utlevererat minus redan returnerat. */
  returnableQuantity: number;
};

// Omit: en ren korsning hade gett `items` typen OrderItemRow[] & OrderItemProgress[],
// och då plockar TypeScript elementtypen ur den första — fälten nedan syns inte.
export type OrderDetail = Omit<OrderWithItems, 'items'> & {
  clientId: number | null;
  items: OrderItemProgress[];
  refunds: RefundRow[];
  fulfillments: FulfillmentRow[];
  events: OrderEventRow[];
};

/**
 * Hur många enheter per orderrad som redan är levererade. Makulerade
 * försändelser räknas inte — de har lämnat tillbaka sitt utrymme.
 *
 * Både spärren i `createFulfillment` och adminformuläret läser härifrån. Ligger
 * de på var sitt uttryck börjar de förr eller senare svara olika, och då visar
 * formuläret en ruta som servern sedan nekar.
 */
async function fulfilledPerItem(orderId: number): Promise<Map<number, number>> {
  const result = await getDb().execute(sql`
    select oi.id,
      coalesce(sum(fi.quantity) filter (where f.status <> 'cancelled'), 0)::int as fulfilled
    from order_items oi
    left join fulfillment_items fi on fi.order_item_id = oi.id
    left join fulfillments f on f.id = fi.fulfillment_id
    where oi.order_id = ${orderId}
    group by oi.id
  `);
  return new Map(
    (result.rows as Array<{ id: number; fulfilled: number }>).map(row => [
      Number(row.id),
      Number(row.fulfilled),
    ])
  );
}

/** Hur mycket av varje rad som kommit tillbaka, oavsett om det lades i lager. */
async function returnedPerItem(orderId: number): Promise<Map<number, number>> {
  const result = await getDb().execute(sql`
    select oi.id, coalesce(sum(oir.quantity), 0)::int as returned
    from order_items oi
    left join order_item_returns oir on oir.order_item_id = oi.id
    where oi.order_id = ${orderId}
    group by oi.id
  `);
  return new Map(
    (result.rows as Array<{ id: number; returned: number }>).map(row => [
      Number(row.id),
      Number(row.returned),
    ])
  );
}

export type OrderSnapshot = {
  customerNo?: string | null;
  paymentMethod?: 'checkout' | 'invoice';
  discount?: { id: number; code: string; amountMinor: number } | null;
  /** `id` är null för en frakt som satts för hand på en manuell faktura. */
  shipping?: { id: number | null; name: string; amountMinor: number } | null;
  /** Hur momsen räknades vid köpet. Se lib/vat.ts och migration 0021. */
  vat?: { mode: 'explicit' | 'automatic'; bps: number; rateId: string | null } | null;
};

/**
 * Läggs upp innan Stripe-sessionen skapas, så att raderna finns kvar även om
 * kunden aldrig betalar. Stripes metadata rymmer bara 500 tecken per fält —
 * en korg med många rader får inte plats där, så ordern bär raderna och
 * sessionen bär bara ordernumret.
 */
export async function createPendingOrder(
  lines: PricedLine[],
  locale: string,
  cart?: { id: string; version: number },
  snapshot: OrderSnapshot = {}
): Promise<number> {
  const subtotal = lines.reduce((sum, line) => sum + line.unitAmountMinor * line.quantity, 0);
  const discountMinor = snapshot.discount?.amountMinor ?? 0;
  const shippingMinor = snapshot.shipping?.amountMinor ?? 0;
  // Beloppen är exklusive moms. Den förväntade momsen skrivs in redan här så
  // att en obetald order inte påstår att den är momsfri; webhooken skriver
  // sedan över med Stripes faktiska `amount_tax` när betalningen är gjord.
  // Frakten räknas med i underlaget (`orderTotals`).
  const { taxMinor, totalMinor: total } = orderTotals({
    subtotalMinor: subtotal,
    discountMinor,
    shippingMinor,
    percent: snapshot.vat ? snapshot.vat.bps / 100 : undefined,
  });
  // Vilken version av mängdrabatten raderna prissattes under. Beloppen fryses
  // ändå per rad, men versionen är det som gör att regeln bakom dem går att ta
  // fram i efterhand — se pricing_config_versions (0028).
  const pricingVersion = await currentPricingVersion().catch(() => FALLBACK_PRICING_VERSION);
  const pendingSessionId = `pending_${crypto.randomUUID()}`;
  const payload = JSON.stringify(
    lines.map(line => ({
      variantId: line.variantId,
      sku: line.sku,
      title: line.title,
      quantity: line.quantity,
      unitAmountMinor: line.unitAmountMinor,
    }))
  );

  // Neon HTTP saknar interaktiva transaktioner. En enda dataändrande CTE gör
  // därför orderhuvud + rader atomiska ändå. För en egen korg krävs exakt den
  // version som prissattes; en samtidig korgändring kan inte frysa gamla rader.
  const result = await getDb().execute(sql`
    with eligible_cart as (
      select id from carts
      where id = ${cart?.id ?? null}
        and version = ${cart?.version ?? null}
        and status = 'active'
        and expires_at > now()
      for update
    ), new_order as (
      insert into orders (
        stripe_session_id, status, payment_status, subtotal_minor,
        discount_code_id, discount_code, discount_minor,
        shipping_rule_id, shipping_method, shipping_minor,
        tax_minor, vat_mode, vat_bps, vat_rate_id,
        total_minor, currency, locale, cart_id, cart_version, test_mode, payment_method,
        pricing_version
      )
      select ${pendingSessionId}, 'pending', 'pending', ${subtotal},
             ${snapshot.discount?.id ?? null}, ${snapshot.discount?.code ?? null}, ${discountMinor},
             ${snapshot.shipping?.id ?? null}, ${snapshot.shipping?.name ?? null}, ${shippingMinor},
             ${taxMinor}, ${snapshot.vat?.mode ?? null}, ${snapshot.vat?.bps ?? null},
             ${snapshot.vat?.rateId ?? null},
             ${total}, ${lines[0].currency}, ${locale},
             ${cart?.id ?? null}, ${cart?.version ?? null}, ${stripeTestMode()},
             ${snapshot.paymentMethod ?? 'checkout'}, ${pricingVersion}
      where ${cart?.id ?? null}::text is null
         or exists (select 1 from eligible_cart)
      on conflict (cart_id, cart_version)
        where cart_id is not null and cart_version is not null
        do nothing
      returning id, payment_method
    ), payload as (
      select * from jsonb_to_recordset(${payload}::jsonb) as x(
        "variantId" integer,
        sku text,
        title text,
        quantity integer,
        "unitAmountMinor" integer
      )
    ), inserted_items as (
      insert into order_items (order_id, variant_id, sku, title, quantity, unit_amount_minor)
      select new_order.id, payload."variantId", payload.sku, payload.title,
             payload.quantity, payload."unitAmountMinor"
      from new_order cross join payload
      returning order_id
    )
    select id, payment_method from new_order
    union all
    select id, payment_method from orders
    where cart_id = ${cart?.id ?? null} and cart_version = ${cart?.version ?? null}
      and not exists (select 1 from new_order)
    limit 1
  `);
  const row = (result.rows as Array<{ id: number; payment_method: string | null }>)[0];
  if (!row) throw new Error('Cart changed while checkout was starting.');
  // The insert lost the race for this cart version, so the row above is an
  // attempt someone else already started. Handing it back blindly let a card
  // checkout and an invoice run against the *same* order: both would reserve
  // its stock, both would build a payable object in Stripe, only one could
  // attach — and whichever lost then released stock that the survivor still
  // expects to ship. An attempt started under the other payment method is not
  // ours to resume.
  const existingMethod = row.payment_method ?? 'checkout';
  const requestedMethod = snapshot.paymentMethod ?? 'checkout';
  if (existingMethod !== requestedMethod) throw new PaymentMethodConflictError(existingMethod);
  return Number(row.id);
}

export async function attachSession(orderId: number, sessionId: string): Promise<void> {
  const [attached] = await getDb()
    .update(orders)
    .set({ stripeSessionId: sessionId, updatedAt: new Date() })
    .where(and(eq(orders.id, orderId), sql`${orders.stripeSessionId} like 'pending_%'`))
    .returning({ id: orders.id });
  if (!attached) {
    const [existing] = await getDb()
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.stripeSessionId, sessionId)))
      .limit(1);
    if (!existing) throw new Error('Stripe session could not be attached to the order.');
  }
}

/**
 * Invoice orders have customer data before they are paid (unlike hosted
 * Checkout, which supplies it in the completed-session webhook). Persist it
 * alongside the pending order so the invoice and the local order agree.
 */
export async function setPendingOrderCustomerDetails(input: {
  orderId: number;
  /** Webbkontot, när det finns ett. En manuell faktura har inget (§10.8). */
  customerId: number | null;
  /** Företaget ordern hör till (0047). */
  clientId: number;
  email: string;
  customerName: string;
  shippingAddress: Record<string, string | null>;
  billingAddress: Record<string, string | null>;
  taxId: string;
}): Promise<void> {
  await getDb()
    .update(orders)
    .set({
      customerId: input.customerId,
      clientId: input.clientId,
      email: input.email,
      customerName: input.customerName,
      shippingAddress: input.shippingAddress,
      billingAddress: input.billingAddress,
      taxIdType: 'org_no',
      taxIdValue: input.taxId,
      updatedAt: new Date(),
    })
    .where(and(eq(orders.id, input.orderId), eq(orders.paymentStatus, 'pending')));
}

/**
 * Recover the order/session link from metadata when session creation succeeded
 * but the following database write did not. Unknown Stripe sessions are never
 * allowed to create customers or orders through the webhook.
 */
export async function reconcileOrderSession(
  orderId: number | null,
  sessionId: string
): Promise<number | null> {
  const result = await getDb().execute(sql`
    update orders set stripe_session_id = ${sessionId}, updated_at = now()
    where stripe_session_id = ${sessionId}
       or (
         id = ${orderId}
         and ${orderId}::int is not null
         and stripe_session_id like 'pending_%'
         and status = 'pending'
       )
    returning id
  `);
  const row = result.rows[0] as { id: number } | undefined;
  return row ? Number(row.id) : null;
}

/**
 * Skrivs av webhooken. Beloppen tas från Stripe och inte från vår egen
 * uträkning: det är dem kunden faktiskt debiterats.
 *
 * Idempotent — en omsänd webhook skriver samma värden igen utan att skapa
 * något nytt.
 */
export async function markOrderPaid(input: {
  sessionId: string;
  paymentIntentId: string | null;
  email: string | null;
  stripeCustomerId?: string | null;
  phone?: string | null;
  customerNo?: string | null;
  customerName: string | null;
  shippingAddress: Record<string, string | null> | null;
  /** Fakturaadressen — en momsfaktura måste bära köparens uppgifter. */
  billingAddress?: Record<string, string | null> | null;
  /** Köparens org-/VAT-nummer som Stripe samlade in, t.ex. `eu_vat`/`se_vat`. */
  taxId?: { type: string; value: string } | null;
  subtotalMinor: number;
  discountMinor?: number;
  shippingMinor?: number;
  taxMinor: number;
  totalMinor: number;
  currency: string;
  /**
   * Koppla köparen till ett webbkonto. Kortkassan gör det (§6.6). En
   * registrerad bankbetalning gör det inte: en manuell faktura skapar aldrig
   * något webbkonto (§10.8).
   */
  linkAccount?: boolean;
  /** Vem som registrerade betalningen, för orderns historik. */
  actor?: string;
  /**
   * Betalningsdagen som svensk kalenderdag (ÅÅÅÅ-MM-DD), när den är känd:
   * dagen admin angav för en bankbetalning. Annars i dag (§16.2).
   */
  paidOn?: string;
}): Promise<{ orderId: number; stockReady: boolean; newlyPaid: boolean }> {
  const [target] = await getDb()
    .select({
      id: orders.id,
      paymentStatus: orders.paymentStatus,
      status: orders.status,
      // Vad vi räknade fram när kassan öppnades. Stripes belopp skrivs över
      // det nedan — Stripe är sanningen om vad som faktiskt debiterades — men
      // skillnaden mellan de två är värd att veta om, och den försvann förr.
      expectedTotalMinor: orders.totalMinor,
    })
    .from(orders)
    .where(eq(orders.stripeSessionId, input.sessionId))
    .limit(1);
  if (!target) throw new Error(`No Linnevik order is linked to Stripe session ${input.sessionId}.`);

  // An order cancelled in admin must not be revived by a late payment — e.g. a
  // customer paying an invoice that was voided a moment too late. The money did
  // reach Stripe, so flag it for a human (refund / credit note) instead of
  // silently flipping the order back to paid.
  if (target.status === 'cancelled') {
    await raiseAlert({
      kind: 'webhook.unmatched_session',
      key: `cancelled-order-paid:${input.sessionId}`,
      subject: 'Betalning mottagen för en avbruten order',
      detail: {
        order: target.id,
        session: input.sessionId,
        belopp: input.totalMinor,
        valuta: input.currency,
      },
    });
    return { orderId: target.id, stockReady: false, newlyPaid: false };
  }

  const newlyPaid = !['paid', 'partially_refunded', 'refunded'].includes(target.paymentStatus);

  // A second successful event (or scheduled reconciliation) must not inspect
  // a reservation that fulfillment may already have consumed. The first paid
  // transition owns the stock, customer and event writes.
  if (!newlyPaid) {
    return {
      orderId: target.id,
      stockReady: target.status !== 'stock_exception',
      newlyPaid: false,
    };
  }

  // New checkouts arrive here with an active pre-payment reservation. For an
  // older session created before that policy, this makes one strict recovery
  // attempt. It either reserves every tracked line or none.
  const stockReady = await reserveOrderStockStrict(target.id, 'stripe', null);
  const linkAccount = Boolean(input.email) && input.linkAccount !== false;
  const customerId = linkAccount && input.email
    ? await upsertCustomerFromCheckout({
        email: input.email,
        stripeCustomerId: input.stripeCustomerId,
        name: input.customerName,
        phone: input.phone,
        customerNo: input.customerNo,
        shippingAddress: input.shippingAddress,
        billingAddress: input.billingAddress,
        taxId: input.taxId,
      })
    : null;
  const result = await getDb().execute(sql`
    with updated_order as (
      update orders set
        -- En pausad order förblir pausad när betalningen kommer (§8.9).
        -- Admin återupptar den, och då följer statusen betalningen.
        status = case
          when orders.status in ('on_hold', 'disputed') then orders.status
          else ${stockReady ? 'paid' : 'stock_exception'}
        end,
        payment_status = case when refunded_minor > 0 then payment_status else 'paid' end,
        -- Betalningsdagen, i svensk tid. Exporten räknar ordern hit (§16.2).
        paid_on = coalesce(
          orders.paid_on,
          ${input.paidOn ?? null}::date,
          (now() at time zone 'Europe/Stockholm')::date
        ),
        -- Utan kontokoppling behåller ordern den kund den redan har.
        customer_id = coalesce(${customerId}, customer_id),
        stripe_payment_intent_id = ${input.paymentIntentId},
        email = ${input.email},
        customer_name = ${input.customerName},
        shipping_address = ${JSON.stringify(input.shippingAddress)}::jsonb,
        billing_address = ${JSON.stringify(input.billingAddress ?? null)}::jsonb,
        -- coalesce: en omsänd webhook utan uppgifterna ska inte radera dem.
        tax_id_type = coalesce(${input.taxId?.type ?? null}, orders.tax_id_type),
        tax_id_value = coalesce(${input.taxId?.value ?? null}, orders.tax_id_value),
        subtotal_minor = ${input.subtotalMinor},
        discount_minor = ${input.discountMinor ?? 0},
        shipping_minor = ${input.shippingMinor ?? 0},
        tax_minor = ${input.taxMinor},
        total_minor = ${input.totalMinor},
        currency = ${input.currency},
        updated_at = now()
      where id = ${target.id} and stripe_session_id = ${input.sessionId}
        and payment_status not in ('paid', 'partially_refunded', 'refunded')
      returning id, cart_id, discount_code_id, discount_minor, email
    ), redemption as (
      insert into discount_redemptions (
        discount_code_id, order_id, customer_id, email, amount_minor
      )
      select discount_code_id, id, ${customerId}, email, discount_minor
      from updated_order where discount_code_id is not null
      on conflict (order_id) do nothing
    ), event as (
      insert into order_events (order_id, kind, actor, detail)
      select id, 'payment.paid', ${input.actor ?? 'stripe'},
             -- Explicit ::text: jsonb_build_object tar "any", och Postgres kan
             -- inte härleda typen på en obunden parameter där. Utan casten
             -- faller hela satsen på "could not determine data type".
             jsonb_build_object('payment_intent_id', ${input.paymentIntentId}::text)
      from updated_order
    ), stock_event as (
      insert into order_events (order_id, kind, actor, detail)
      select id, 'inventory.stock_exception', 'system',
             jsonb_build_object('reason', 'Paid order has no complete stock reservation')
      from updated_order where not ${stockReady}
    ), cart_update as (
      update carts set status = 'converted', updated_at = now()
      where id in (select cart_id from updated_order where cart_id is not null)
    )
    select id from updated_order
  `);
  const row = result.rows[0] as { id: number } | undefined;
  if (!row) {
    // Another paid event won the compare-and-set after our initial read.
    const [current] = await getDb()
      .select({ id: orders.id, status: orders.status, paymentStatus: orders.paymentStatus })
      .from(orders)
      .where(and(eq(orders.id, target.id), eq(orders.stripeSessionId, input.sessionId)))
      .limit(1);
    if (current && ['paid', 'partially_refunded', 'refunded'].includes(current.paymentStatus)) {
      return {
        orderId: current.id,
        stockReady: current.status !== 'stock_exception',
        newlyPaid: false,
      };
    }
    throw new Error('Paid order could not be updated.');
  }
  // Ett inaktivt webbkonto kan inte köpa (§11.9), och kassan stoppar det. Har
  // Stripe ändå tagit betalt med kontots adress — en adress som angavs först
  // hos Stripe, eller ett konto som gjordes inaktivt under köpet — kopplas
  // ordern inte till kontot. Admin avgör om ordern skickas eller återbetalas.
  if (linkAccount && customerId === null) {
    await raiseAlert({
      kind: 'order.inactive_account',
      key: `order:${row.id}:inactive-account`,
      subject: `Order ${row.id} betalades med e-posten för ett inaktivt webbkonto`,
      detail: { order: Number(row.id), epost: input.email },
      href: `/admin/orders/${row.id}`,
    });
  }

  // Debiterat belopp mot förväntat. En krona i glapp är avrundning mellan vår
  // momsberäkning och Stripes; mer än så betyder att något ändrats under
  // kassan — ett pris, en rabatt, en fraktregel — och då vill vi veta vilken
  // order det gäller innan den bokförs.
  const drift = Math.abs(input.totalMinor - target.expectedTotalMinor);
  if (amountDrifted(target.expectedTotalMinor, input.totalMinor)) {
    await raiseAlert({
      kind: 'order.amount_mismatch',
      key: `order:${row.id}:amount`,
      subject: `Order ${row.id} debiterades ${(drift / 100).toFixed(2)} kr från det vi räknade fram`,
      detail: {
        order: Number(row.id),
        vi_raknade: target.expectedTotalMinor,
        stripe_debiterade: input.totalMinor,
        valuta: input.currency,
      },
      href: `/admin/orders/${row.id}`,
    });
  }

  // En betald order utan komplett reservation går inte att skicka. Statusen
  // sätts redan ovan, men den syns bara för den som läser orderlistan just då.
  if (!stockReady) {
    await raiseAlert({
      kind: 'order.stock_exception',
      key: `order:${row.id}:stock`,
      subject: `Order ${row.id} är betald men saknar lagerreservation`,
      detail: { order: Number(row.id), belopp: input.totalMinor, epost: input.email },
      href: `/admin/orders/${row.id}`,
    });
  }
  return { orderId: Number(row.id), stockReady, newlyPaid };
}

/** Release a pre-payment reservation and reopen its cart after setup failed. */
export async function abandonPendingOrder(orderId: number, reason: string): Promise<void> {
  await releaseOrderStock(orderId, 'checkout', reason);
  await getDb().execute(sql`
    with failed_order as (
      update orders set status = 'failed', payment_status = 'failed', updated_at = now()
      where id = ${orderId} and status = 'pending' and payment_status = 'pending'
      returning id, cart_id
    ), event as (
      insert into order_events (order_id, kind, actor, detail)
      select id, 'payment.failed', 'checkout', jsonb_build_object('reason', ${reason}::text)
      from failed_order
    )
    update carts set status = 'active', version = version + 1,
      checkout_started_at = null, updated_at = now()
    where id in (select cart_id from failed_order where cart_id is not null)
  `);
}

export async function markOrderFailed(sessionId: string, status: 'expired' | 'failed'): Promise<void> {
  const result = await getDb().execute(sql`
    with updated_order as (
      update orders set status = ${status}, payment_status = ${status}, updated_at = now()
      -- En avbeställd order är ett beslut någon fattat och skrivit under med
      -- sitt namn. Den voidade fakturan som följer på beslutet får inte skriva
      -- om det till "failed", som betyder att en betalning gick fel.
      where stripe_session_id = ${sessionId} and payment_status = 'pending'
        and status <> 'cancelled'
      returning id, cart_id
    ), event as (
      insert into order_events (order_id, kind, actor, detail)
      select id, ${`payment.${status}`}, 'stripe', '{}'::jsonb from updated_order
    ), cart_update as (
      update carts set
        status = 'active',
        version = version + 1,
        checkout_started_at = null,
        updated_at = now()
      where id in (select cart_id from updated_order where cart_id is not null)
    )
    select id from updated_order
  `);
  const row = result.rows[0] as { id: number } | undefined;
  // Checkout binds stock before payment, so a failed/expired session releases
  // it and makes the cart editable again.
  if (row) await releaseOrderStock(Number(row.id), 'stripe', `Payment ${status}`);
}

export async function getOrderBySession(sessionId: string): Promise<OrderWithItems | null> {
  const [order] = await getDb().select().from(orders).where(eq(orders.stripeSessionId, sessionId)).limit(1);
  if (!order) return null;
  const items = await getDb().select().from(orderItems).where(eq(orderItems.orderId, order.id));
  return { ...order, items };
}

export async function getOrderByCartVersion(
  cartId: string,
  cartVersion: number
): Promise<OrderWithItems | null> {
  const [order] = await getDb()
    .select()
    .from(orders)
    .where(and(eq(orders.cartId, cartId), eq(orders.cartVersion, cartVersion)))
    .limit(1);
  if (!order) return null;
  const items = await getDb().select().from(orderItems).where(eq(orderItems.orderId, order.id));
  return { ...order, items };
}

export async function listRecentOrders(limit = 50): Promise<OrderRow[]> {
  return getDb().select().from(orders).orderBy(desc(orders.createdAt)).limit(limit);
}

/**
 * Sökning i orderlistan: ordernummer eller OCR-nummer exakt, och namn,
 * e-post, fakturamejl eller org-/momsnummer som delsträng. Söker i alla
 * ordrar, inte bara de senaste som listan annars visar.
 */
export async function searchOrders(search: OrderSearch, limit = 200): Promise<OrderRow[]> {
  const conditions = [
    ilike(orders.email, search.pattern),
    ilike(orders.customerName, search.pattern),
    ilike(orders.taxIdValue, search.pattern),
  ];
  if (search.ids.length > 0) conditions.push(inArray(orders.id, search.ids));
  return getDb()
    .select()
    .from(orders)
    .where(or(...conditions))
    .orderBy(desc(orders.createdAt))
    .limit(limit);
}

/**
 * Fakturaordrar där pengarna inte kommit in: obetalda och inte avbeställda.
 * Samma urval som avstämningen följer upp, så listan och larmen säger samma
 * sak. Äldst först — det är den som legat längst som brådskar.
 */
const unpaidInvoiceWhere = () =>
  and(
    eq(orders.paymentMethod, 'invoice'),
    eq(orders.paymentStatus, 'pending'),
    notInArray(orders.status, ['cancelled', 'expired', 'failed'])
  );

export async function listUnpaidInvoiceOrders(limit = 200): Promise<OrderRow[]> {
  return getDb()
    .select()
    .from(orders)
    .where(unpaidInvoiceWhere())
    .orderBy(asc(orders.createdAt))
    .limit(limit);
}

export async function countUnpaidInvoiceOrders(): Promise<number> {
  const [row] = await getDb()
    .select({ count: sql<number>`count(*)::int` })
    .from(orders)
    .where(unpaidInvoiceWhere());
  return Number(row?.count ?? 0);
}

export async function getOrderById(id: number): Promise<OrderDetail | null> {
  const [order] = await getDb().select().from(orders).where(eq(orders.id, id)).limit(1);
  if (!order) return null;
  const [items, orderRefunds, orderFulfillments, events, fulfilled, returned, customer] = await Promise.all([
    getDb().select().from(orderItems).where(eq(orderItems.orderId, id)),
    getDb().select().from(refunds).where(eq(refunds.orderId, id)).orderBy(desc(refunds.createdAt)),
    getDb().select().from(fulfillments).where(eq(fulfillments.orderId, id)).orderBy(desc(fulfillments.createdAt)),
    getDb().select().from(orderEvents).where(eq(orderEvents.orderId, id)).orderBy(desc(orderEvents.createdAt)),
    fulfilledPerItem(id),
    returnedPerItem(id),
    order.customerId
      ? getDb()
          .select({ clientId: customers.clientId })
          .from(customers)
          .where(eq(customers.id, order.customerId))
          .limit(1)
      : Promise.resolve([]),
  ]);
  const withProgress: OrderItemProgress[] = items.map(item => {
    const fulfilledQuantity = fulfilled.get(item.id) ?? 0;
    const returnedQuantity = returned.get(item.id) ?? 0;
    return {
      ...item,
      fulfilledQuantity,
      remainingQuantity: Math.max(0, item.quantity - fulfilledQuantity),
      returnedQuantity,
      // Samma räkning som spärren i returnOrderItems: bara det som gått ut
      // genom dörren kan komma tillbaka, och bara en gång.
      returnableQuantity: Math.max(0, fulfilledQuantity - returnedQuantity),
    };
  });
  return {
    ...order,
    clientId: customer[0]?.clientId ?? null,
    items: withProgress,
    refunds: orderRefunds,
    fulfillments: orderFulfillments,
    events,
  };
}

export async function updateOrderManagement(
  id: number,
  patch: { status?: string },
  actor: string
): Promise<OrderRow | null> {
  // En avbokad fakturaorder makulerar sin faktura (§8.8). Fakturan står kvar
  // med sitt nummer (§9.5). Görs före avbokningen, så att en avbokad order
  // aldrig har en gällande faktura.
  if (patch.status === 'cancelled') {
    const [existing] = await getDb()
      .select({ status: orders.status, paymentStatus: orders.paymentStatus })
      .from(orders)
      .where(eq(orders.id, id))
      .limit(1);
    if (existing && existing.status !== 'cancelled' && existing.paymentStatus === 'pending') {
      if (await voidInvoiceForOrder(id, actor)) {
        await getDb().insert(orderEvents).values({
          orderId: id,
          kind: 'order.updated',
          actor,
          detail: { invoiceVoided: true },
        });
      }
    }
  }

  const [row] = await getDb()
    .update(orders)
    .set({
      status: patch.status,
      cancelledAt: patch.status === 'cancelled' ? new Date() : undefined,
      updatedAt: new Date(),
    })
    .where(eq(orders.id, id))
    .returning();
  if (row) {
    await getDb().insert(orderEvents).values({
      orderId: id,
      kind: 'order.updated',
      actor,
      detail: patch,
    });
    if (patch.status === 'cancelled') {
      await releaseOrderStock(id, actor, 'Order cancelled');
      // Betalningen kommer aldrig. Utan det här låg ordern kvar som `pending`
      // och plockades upp av fakturaavstämningen varje natt, som i sin tur
      // hade skrivit om den avbeställda ordern till `failed`.
      await getDb().execute(sql`
        update orders set payment_status = 'failed', updated_at = now()
        where id = ${id} and payment_status = 'pending'
      `);
    }
  }
  return row ?? null;
}

/**
 * Reserverar ett återbetalningsbelopp *innan* Stripe anropas.
 *
 * Kontrollen i rutten läste `refunded_minor`, jämförde mot summan och ringde
 * sedan Stripe. Två samtidiga delåterbetalningar hann läsa samma värde: båda
 * såg beloppet som möjligt, båda gick igenom, och ordern kunde betalas
 * tillbaka mer än den var värd. En enda villkorad UPDATE tar radlåset och
 * serialiserar dem — den andra ser vad den första redan lagt på och får noll
 * rader tillbaka.
 *
 * `payment_status` rörs inte här. Den räknas om av `recordRefund` när Stripe
 * svarat, och av `syncRefundedTotal` när anropet misslyckades och
 * reservationen ska släppas.
 */
export async function claimRefundAmount(orderId: number, amountMinor: number): Promise<boolean> {
  const result = await getDb().execute(sql`
    update orders
       set refunded_minor = refunded_minor + ${amountMinor}, updated_at = now()
     where id = ${orderId}
       and refunded_minor + ${amountMinor} <= total_minor
    returning id
  `);
  return result.rows.length > 0;
}

/**
 * Skriver om `refunded_minor` och `payment_status` från refunds-tabellen.
 *
 * Används för att släppa en reservation som Stripe aldrig tog emot. Summan
 * räknas över `pending` och `succeeded`, samma regel som `recordRefund`.
 */
export async function syncRefundedTotal(orderId: number): Promise<void> {
  await getDb().execute(sql`
    update orders o
       set refunded_minor = r.total,
           payment_status = case
             when r.total >= o.total_minor then 'refunded'
             when r.total > 0 then 'partially_refunded'
             else o.payment_status
           end,
           updated_at = now()
      from (
        select coalesce(sum(amount_minor), 0)::int as total
          from refunds
         where order_id = ${orderId} and status in ('pending', 'succeeded')
      ) r
     where o.id = ${orderId}
  `);
}

export async function recordRefund(input: {
  orderId: number;
  stripeRefundId: string;
  amountMinor: number;
  /** Utgående moms som återbetalningen vänder tillbaka. Se vat.refundVatMinor. */
  taxMinor: number;
  currency: string;
  reason?: string | null;
  status: string;
  note?: string | null;
  actor: string;
}): Promise<RefundRow> {
  const [row] = await getDb()
    .insert(refunds)
    .values({
      orderId: input.orderId,
      stripeRefundId: input.stripeRefundId,
      amountMinor: input.amountMinor,
      taxMinor: input.taxMinor,
      currency: input.currency,
      reason: input.reason,
      status: input.status,
      note: input.note,
      actor: input.actor,
    })
    .onConflictDoUpdate({
      target: refunds.stripeRefundId,
      set: { status: input.status, updatedAt: new Date() },
    })
    .returning();
  const [{ total }] = await getDb()
    .select({ total: sql<number>`coalesce(sum(${refunds.amountMinor}), 0)::int` })
    .from(refunds)
    .where(and(eq(refunds.orderId, input.orderId), sql`${refunds.status} in ('pending', 'succeeded')`));
  await getDb().execute(sql`
    update orders set refunded_minor = ${total},
      payment_status = case when ${total} >= total_minor then 'refunded' else 'partially_refunded' end,
      updated_at = now() where id = ${input.orderId}
  `);
  await getDb().insert(orderEvents).values({
    orderId: input.orderId,
    kind: 'refund.created',
    actor: input.actor,
    detail: {
      stripeRefundId: input.stripeRefundId,
      amountMinor: input.amountMinor,
      taxMinor: input.taxMinor,
    },
  });
  await releaseStockIfFullyRefunded(input.orderId, input.actor);
  return row;
}

/**
 * Statusen på en återbetalning, och orderns summa räknad om efter den.
 *
 * Summan räknas över `pending` *och* `succeeded`, samma regel som
 * `recordRefund` använder. Den detaljen är inte kosmetisk: räknades bara
 * `succeeded` skulle en återbetalning som ligger kvar i `pending` nolla
 * `refunded_minor`, och adminvyn — som räknar återstående belopp som
 * `total_minor - refunded_minor` — skulle erbjuda samma pengar att betala
 * tillbaka en gång till. Först när Stripe säger `failed` eller `canceled`
 * slutar beloppet räknas, vilket är precis när det faktiskt kom tillbaka.
 */
/**
 * En helt återbetald order som inte har skickats behöver inte sitt lager
 * (§3.5, A11). Reservationen släpps, och ordern behåller den status den har.
 */
export async function releaseStockIfFullyRefunded(orderId: number, actor: string): Promise<boolean> {
  const [order] = await getDb()
    .select({ paymentStatus: orders.paymentStatus, fulfillmentStatus: orders.fulfillmentStatus })
    .from(orders)
    .where(eq(orders.id, orderId));
  if (!order || order.paymentStatus !== 'refunded' || order.fulfillmentStatus !== 'unfulfilled') return false;
  await releaseOrderStock(orderId, actor, 'Order fully refunded before shipping');
  return true;
}

export async function updateRefundStatus(stripeRefundId: string, status: string): Promise<void> {
  const changed = await getDb().execute(sql`
    with changed as (
      update refunds set status = ${status}, updated_at = now()
      where stripe_refund_id = ${stripeRefundId}
      returning order_id
    ), counted as (
      select coalesce(sum(amount_minor), 0)::int as total
      from refunds
      where order_id in (select order_id from changed)
        and status in ('pending', 'succeeded')
    )
    update orders set
      refunded_minor = counted.total,
      payment_status = case
        when counted.total >= total_minor then 'refunded'
        when counted.total > 0 then 'partially_refunded'
        else 'paid'
      end,
      updated_at = now()
    from counted
    where id in (select order_id from changed)
    returning id
  `);
  for (const row of changed.rows as Array<{ id: number }>) {
    await releaseStockIfFullyRefunded(Number(row.id), 'stripe');
  }
}

export async function createFulfillment(input: {
  orderId: number;
  status: 'shipped' | 'delivered';
  carrier?: string | null;
  trackingNumber?: string | null;
  trackingUrl?: string | null;
  note?: string | null;
  items: Array<{ orderItemId: number; quantity: number }>;
  actor: string;
}): Promise<number> {
  if (!input.items.length) throw new Error('Välj minst en rad att leverera.');
  const requested = new Map<number, number>();
  for (const item of input.items) {
    if (!Number.isInteger(item.quantity) || item.quantity < 1) {
      throw new Error('Antalen att leverera måste vara hela tal större än noll.');
    }
    requested.set(item.orderItemId, (requested.get(item.orderItemId) ?? 0) + item.quantity);
  }
  const payload = JSON.stringify(
    [...requested].map(([orderItemId, quantity]) => ({ orderItemId, quantity }))
  );
  const result = await getDb().execute(sql`
    with locked_order as materialized (
      select id from orders
      where id = ${input.orderId}
        and payment_status in ('paid', 'partially_refunded')
        -- Pausad och tvist hindrar leverans (§8.9, A9).
        and status not in ('cancelled', 'failed', 'expired', 'stock_exception', 'on_hold', 'disputed')
      for update
    ), requested as materialized (
      select "orderItemId" as order_item_id, sum(quantity)::int as quantity
      from jsonb_to_recordset(${payload}::jsonb)
        as x("orderItemId" integer, quantity integer)
      group by "orderItemId"
    ), order_lines as materialized (
      select oi.id, oi.quantity as ordered_quantity, oi.variant_id,
             coalesce(pv.inventory_tracked, false) as inventory_tracked,
             coalesce(pv.inventory_quantity, 0) as inventory_quantity,
             coalesce((
               select sum(fi.quantity) from fulfillment_items fi
               join fulfillments f on f.id = fi.fulfillment_id
               where fi.order_item_id = oi.id and f.status <> 'cancelled'
             ), 0)::int as fulfilled_quantity,
             r.id as reservation_id, r.quantity as reserved_quantity, r.status as reservation_status
      from locked_order lo
      join order_items oi on oi.order_id = lo.id
      left join product_variants pv on pv.id = oi.variant_id
      left join inventory_reservations r on r.order_item_id = oi.id
    ), validation as materialized (
      select
        exists (select 1 from locked_order)
        and not exists (
          select 1 from requested req
          left join order_lines ol on ol.id = req.order_item_id
          where ol.id is null
             or req.quantity < 1
             or req.quantity > ol.ordered_quantity - ol.fulfilled_quantity
             or (ol.inventory_tracked and (
                  ol.reservation_status <> 'active'
                  or coalesce(ol.reserved_quantity, 0) < req.quantity
                  or ol.inventory_quantity < req.quantity
                ))
        ) as ok
    ), new_fulfillment as (
      insert into fulfillments (
        order_id, status, carrier, tracking_number, tracking_url, note,
        shipped_at, delivered_at, created_by
      )
      select ${input.orderId}, ${input.status}, ${input.carrier ?? null},
        ${input.trackingNumber ?? null}, ${input.trackingUrl ?? null}, ${input.note ?? null},
        ${new Date()},
        ${input.status === 'delivered' ? new Date() : null}, ${input.actor}
      from validation where ok
      returning id
    ), inserted_items as (
      insert into fulfillment_items (fulfillment_id, order_item_id, quantity)
      select nf.id, req.order_item_id, req.quantity
      from new_fulfillment nf cross join requested req
      returning fulfillment_id, order_item_id, quantity
    ), stock_by_variant as materialized (
      select ol.variant_id, sum(ii.quantity)::int as quantity
      from inserted_items ii join order_lines ol on ol.id = ii.order_item_id
      where ol.inventory_tracked
      group by ol.variant_id
    ), updated_variants as (
      update product_variants pv
      set inventory_quantity = pv.inventory_quantity - sbv.quantity,
          inventory_reserved = pv.inventory_reserved - sbv.quantity,
          updated_at = now()
      from stock_by_variant sbv
      where pv.id = sbv.variant_id
    ), updated_reservations as (
      update inventory_reservations r
      set quantity = r.quantity - ii.quantity,
          status = case when r.quantity - ii.quantity = 0 then 'consumed' else 'active' end,
          updated_at = now()
      from inserted_items ii join order_lines ol on ol.id = ii.order_item_id
      where r.id = ol.reservation_id and ol.inventory_tracked
    ), movements as (
      insert into inventory_movements (
        variant_id, type, quantity, order_id, order_item_id,
        fulfillment_id, reservation_id, actor
      )
      select ol.variant_id, 'fulfill', ii.quantity, ${input.orderId}, ii.order_item_id,
             ii.fulfillment_id, ol.reservation_id, ${input.actor}
      from inserted_items ii join order_lines ol on ol.id = ii.order_item_id
      where ol.inventory_tracked
    ), totals as materialized (
      select sum(ol.ordered_quantity)::int as ordered,
             sum(ol.fulfilled_quantity + coalesce(req.quantity, 0))::int as fulfilled
      from order_lines ol left join requested req on req.order_item_id = ol.id
    ), order_update as (
      update orders set
        fulfillment_status = case when totals.fulfilled >= totals.ordered then 'fulfilled' else 'partial' end,
        updated_at = now()
      from totals
      where id = ${input.orderId} and exists (select 1 from new_fulfillment)
    ), event as (
      insert into order_events (order_id, kind, actor, detail)
      select ${input.orderId}, 'fulfillment.created', ${input.actor},
             jsonb_build_object('status', ${input.status}::text,
                                'tracking_number', ${input.trackingNumber ?? null}::text)
      from new_fulfillment
    )
    select id from new_fulfillment
  `);
  const row = result.rows[0] as { id: number } | undefined;
  if (!row) throw new Error('Ordern kan inte levereras: den är inte betald, är pausad eller saknar lagerreservation.');
  const fulfillmentId = Number(row.id);
  return fulfillmentId;
}

/** Ett fel admin kan rätta själv: fel rad eller för många enheter (§8.10). */
export class OrderReturnError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrderReturnError';
  }
}

/**
 * Returnerade enheter — separat från en Stripe-återbetalning, som bara rör
 * pengar. `restock` avgör om enheterna går tillbaka till säljbart saldo.
 */
export async function returnOrderItems(input: {
  orderId: number;
  items: Array<{ orderItemId: number; quantity: number }>;
  restock: boolean;
  actor: string;
  note?: string | null;
}): Promise<void> {
  if (!input.items.length) throw new OrderReturnError('Välj minst en rad att returnera.');
  const requested = new Map<number, number>();
  for (const item of input.items) {
    if (!Number.isInteger(item.quantity) || item.quantity < 1) {
      throw new OrderReturnError('Antalen att returnera måste vara hela tal större än noll.');
    }
    requested.set(item.orderItemId, (requested.get(item.orderItemId) ?? 0) + item.quantity);
  }
  const items = [...requested].map(([orderItemId, quantity]) => ({ orderItemId, quantity }));
  const payload = JSON.stringify(items);
  const movementType = input.restock ? 'return' : 'return_no_restock';
  // Varje parameter bär sin typ. `jsonb_build_object` tar vilka typer som
  // helst, så en otypad parameter där fäller hela satsen: "could not determine
  // data type of parameter". Så föll varje retur (stresstest 2026-11-28).
  const restock = sql`${input.restock}::boolean`;
  const note = sql`${input.note ?? null}::text`;
  const result = await getDb().execute(sql`
    with locked_order as materialized (
      select id from orders where id = ${input.orderId} for update
    ), requested as materialized (
      select "orderItemId" as order_item_id, sum(quantity)::int as quantity
      from jsonb_to_recordset(${payload}::jsonb)
        as x("orderItemId" integer, quantity integer)
      group by "orderItemId"
    ), progress as materialized (
      select oi.id, oi.variant_id, coalesce(pv.inventory_tracked, false) as inventory_tracked,
             coalesce((
               select sum(fi.quantity) from fulfillment_items fi
               join fulfillments f on f.id = fi.fulfillment_id
               where fi.order_item_id = oi.id and f.status <> 'cancelled'
             ), 0)::int as fulfilled_quantity,
             coalesce((select sum(oir.quantity) from order_item_returns oir
                       where oir.order_item_id = oi.id), 0)::int as returned_quantity
      from locked_order lo
      join order_items oi on oi.order_id = lo.id
      left join product_variants pv on pv.id = oi.variant_id
    ), validation as materialized (
      select exists (select 1 from locked_order)
        and not exists (
          select 1 from requested req
          left join progress p on p.id = req.order_item_id
          where p.id is null or req.quantity < 1
             or req.quantity > p.fulfilled_quantity - p.returned_quantity
        ) as ok
    ), accepted as materialized (
      select req.*, p.variant_id, p.inventory_tracked
      from requested req join progress p on p.id = req.order_item_id
      cross join validation where validation.ok
    ), inserted_returns as (
      insert into order_item_returns (
        order_id, order_item_id, quantity, restock, actor, note
      )
      select ${input.orderId}, order_item_id, quantity, ${restock},
             ${input.actor}, ${note}
      from accepted
      returning id, order_item_id, quantity
    ), stock_by_variant as materialized (
      select variant_id, sum(quantity)::int as quantity
      from accepted
      where ${restock} and inventory_tracked
      group by variant_id
    ), updated_variants as (
      update product_variants pv
      set inventory_quantity = pv.inventory_quantity + sbv.quantity, updated_at = now()
      from stock_by_variant sbv where pv.id = sbv.variant_id
    ), movements as (
      insert into inventory_movements (
        variant_id, type, quantity, order_id, order_item_id, actor, note
      )
      select variant_id, ${movementType}, quantity, ${input.orderId}, order_item_id,
             ${input.actor}, ${note}
      from accepted where inventory_tracked and exists (select 1 from inserted_returns)
      returning id
    ), event as (
      insert into order_events (order_id, kind, actor, detail)
      select ${input.orderId}, 'inventory.returned', ${input.actor},
             jsonb_build_object('items', ${payload}::jsonb, 'restock', ${restock}, 'note', ${note})
      from validation where ok
      returning id
    )
    select id from event
  `);
  if (!result.rows.length) {
    throw new OrderReturnError('Det går inte att returnera fler än som har levererats och inte redan returnerats.');
  }
}
