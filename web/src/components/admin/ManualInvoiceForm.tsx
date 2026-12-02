'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Plus, Search, Trash2 } from 'lucide-react';
import { Button, ErrorNote, Field, Label } from '@/components/admin/Fields';
import { Notice, Panel, Tag } from '@/components/admin/ui';
import { formatMinor, toMinor } from '@/lib/money';
import { adminRequest } from '@/lib/adminRequest';
import type { InvoiceClientOption, InvoiceVariantOption, ManualQuote } from '@/lib/manualInvoice';
import {
  MANUAL_INVOICE_DUE_DAYS_MAX,
  MANUAL_INVOICE_DUE_DAYS_MIN,
  type ManualInvoiceQuoteBody,
  type ManualInvoiceShipping,
} from '@/lib/manualInvoiceInput';

/**
 * Formuläret för en faktura som skapas för hand.
 *
 * Priser, frakt, moms och lagerläge räknas på servern — samma prissättning som
 * korgen — och visas här medan man fyller i. Det man skriver i "Eget pris"
 * ersätter katalogpriset för just den raden; tomt fält betyder katalogens.
 */

type LineState = { variantId: number; quantity: string; ownPrice: string };
type ShippingMode = 'rule' | 'manual' | 'none';

// Bredden sätts där fältet används: med w-full här vann den över w-24 i
// tabellen, och antal och pris krympte så att siffrorna inte syntes.
const inputClass = clsx(
  'rounded-ctl border border-rule bg-surface px-3 py-2 text-[14px] text-ink outline-none transition-colors',
  'placeholder:text-ink-3 focus:border-brand',
  'focus:shadow-[0_0_0_3px_color-mix(in_srgb,var(--adm-brand-text)_22%,transparent)]'
);

/** Kronor som de skrivs: "1 200", "1200,50". Tomt ger NaN. */
function kronorToMinor(input: string): number {
  const cleaned = input.replace(/[\s\u00a0]/g, '').replace(/kr$/i, '');
  return cleaned === '' ? Number.NaN : toMinor(cleaned);
}

function matches(haystack: string, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const text = haystack.toLowerCase();
  return words.every(word => text.includes(word));
}

/**
 * Sökfält med träfflista. Listan ligger i flödet under fältet, inte flytande:
 * panelerna klipper allt som sticker ut (overflow-hidden), så en flytande lista
 * visade bara första raden. Pil upp/ned väljer, Enter tar, Escape tömmer.
 */
function SearchPicker<T>({
  icon,
  label,
  placeholder,
  query,
  onQuery,
  items,
  itemKey,
  renderItem,
  onPick,
  disabled,
  children,
}: {
  icon: React.ReactNode;
  label: string;
  placeholder: string;
  query: string;
  onQuery: (value: string) => void;
  items: T[];
  itemKey: (item: T) => string | number;
  renderItem: (item: T) => React.ReactNode;
  onPick: (item: T) => void;
  disabled?: boolean;
  /** Visas under fältet, t.ex. "ingen träff". */
  children?: React.ReactNode;
}) {
  const listId = useId();
  const [active, setActive] = useState(0);
  const current = Math.min(active, Math.max(0, items.length - 1));

  function pick(item: T) {
    setActive(0);
    onPick(item);
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape') {
      onQuery('');
      return;
    }
    if (!items.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive((current + 1) % items.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((current - 1 + items.length) % items.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (!disabled) pick(items[current]);
    }
  }

  return (
    <div>
      <div className="relative">
        <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-3">{icon}</span>
        <input
          value={query}
          onChange={event => {
            setActive(0);
            onQuery(event.target.value);
          }}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          aria-label={label}
          role="combobox"
          aria-expanded={items.length > 0}
          aria-controls={listId}
          aria-activedescendant={items.length ? `${listId}-${current}` : undefined}
          autoComplete="off"
          spellCheck={false}
          className={clsx(inputClass, 'w-full pl-9')}
        />
      </div>
      {items.length > 0 && (
        <ul
          id={listId}
          role="listbox"
          className="mt-1.5 max-h-80 overflow-y-auto rounded-ctl border border-rule bg-plane py-1"
        >
          {items.map((item, index) => (
            <li key={itemKey(item)} id={`${listId}-${index}`} role="option" aria-selected={index === current}>
              <button
                type="button"
                tabIndex={-1}
                disabled={disabled}
                onMouseEnter={() => setActive(index)}
                onClick={() => pick(item)}
                className={clsx(
                  'block w-full px-3 py-2 text-left text-[13.5px] transition-colors disabled:opacity-60',
                  index === current ? 'bg-surface' : 'hover:bg-surface'
                )}
              >
                {renderItem(item)}
              </button>
            </li>
          ))}
        </ul>
      )}
      {children}
    </div>
  );
}

export default function ManualInvoiceForm({
  clients,
  variants,
  defaultDueDays,
  bankgiro,
  bankAccount,
  commerceEnabled,
}: {
  clients: InvoiceClientOption[];
  variants: InvoiceVariantOption[];
  defaultDueDays: number;
  /** Bankgirot som står på fakturan; null om det inte är inställt. */
  bankgiro: string | null;
  /** Sant när ett bankkonto är inställt. Räcker för fakturan när bankgiro saknas. */
  bankAccount: boolean;
  /** OWNED_COMMERCE_ENABLED. Avstängd kassa nekar fakturan på servern. */
  commerceEnabled: boolean;
}) {
  const router = useRouter();

  // ── Kund ──
  const [clientQuery, setClientQuery] = useState('');
  const [client, setClient] = useState<InvoiceClientOption | null>(null);
  const [companyName, setCompanyName] = useState('');
  const [orgNumber, setOrgNumber] = useState('');
  const [email, setEmail] = useState('');
  const [line1, setLine1] = useState('');
  const [line2, setLine2] = useState('');
  const [postalCode, setPostalCode] = useState('');
  const [city, setCity] = useState('');
  const [reference, setReference] = useState('');
  const [purchaseOrder, setPurchaseOrder] = useState('');

  // Vilket företag som helst kan faktureras. Taggen Tvätterikund visas bara
  // (§10.2) och ändrar ingenting när företaget väljs.
  function chooseClient(next: InvoiceClientOption) {
    setClient(next);
    setClientQuery('');
    setCompanyName(next.name);
    setOrgNumber(next.orgNumber ?? '');
    setEmail(next.invoiceEmail?.trim() || next.emails[0] || '');
    setLine1(next.address.line1);
    setLine2(next.address.line2);
    setPostalCode(next.address.postalCode);
    setCity(next.address.city);
    setReference(next.contactName ?? '');
  }

  const clientMatches = useMemo(() => {
    if (!clientQuery.trim()) return [];
    return clients
      .filter(option => matches(`${option.name} ${option.customerNo} ${option.orgNumber ?? ''} ${option.emails.join(' ')}`, clientQuery))
      .slice(0, 8);
  }, [clients, clientQuery]);

  // ── Rader ──
  const [lines, setLines] = useState<LineState[]>([]);
  const [productQuery, setProductQuery] = useState('');
  const variantById = useMemo(() => new Map(variants.map(variant => [variant.variantId, variant])), [variants]);
  const productMatches = useMemo(() => {
    if (!productQuery.trim()) return [];
    return variants
      .filter(variant => matches(`${variant.title} ${variant.sku} ${variant.options}`, productQuery))
      .slice(0, 10);
  }, [variants, productQuery]);

  function addVariant(variantId: number) {
    setProductQuery('');
    setLines(current =>
      current.some(line => line.variantId === variantId)
        ? current.map(line =>
            line.variantId === variantId ? { ...line, quantity: String((Number(line.quantity) || 0) + 1) } : line
          )
        : [...current, { variantId, quantity: '1', ownPrice: '' }]
    );
  }
  function updateLine(variantId: number, patch: Partial<LineState>) {
    setLines(current => current.map(line => (line.variantId === variantId ? { ...line, ...patch } : line)));
  }
  function removeLine(variantId: number) {
    setLines(current => current.filter(line => line.variantId !== variantId));
  }

  // ── Frakt och villkor ──
  const [shippingMode, setShippingMode] = useState<ShippingMode>('rule');
  const [shippingName, setShippingName] = useState('Frakt');
  const [shippingAmount, setShippingAmount] = useState('');
  const [dueDays, setDueDays] = useState(String(defaultDueDays));
  const [memo, setMemo] = useState('');
  const [note, setNote] = useState('');

  // ── Gemensam form för offert och skapande ──
  const lineError = lines.some(line => {
    const quantity = Number(line.quantity);
    if (!Number.isInteger(quantity) || quantity < 1) return true;
    return line.ownPrice.trim() !== '' && !(kronorToMinor(line.ownPrice) >= 0);
  });
  const shippingError = shippingMode === 'manual' && !(kronorToMinor(shippingAmount) >= 0);
  const payloadLines = lines.map(line => ({
    variantId: line.variantId,
    quantity: Number(line.quantity),
    unitAmountMinor: line.ownPrice.trim() === '' ? null : kronorToMinor(line.ownPrice),
  }));
  const payloadShipping: ManualInvoiceShipping =
    shippingMode === 'manual'
      ? { mode: 'manual', name: shippingName, amountMinor: kronorToMinor(shippingAmount) }
      : { mode: shippingMode };
  const quoteBody: ManualInvoiceQuoteBody = { lines: payloadLines, shipping: payloadShipping };
  const quoteKey = JSON.stringify(quoteBody);

  // ── Offert från servern ──
  const [quote, setQuote] = useState<ManualQuote | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [quoting, setQuoting] = useState(false);
  const quoteRequest = useRef(0);

  useEffect(() => {
    if (!lines.length || lineError || shippingError) {
      // Ett svar som redan är på väg ska inte landa efter att raderna tömts.
      quoteRequest.current++;
      setQuote(null);
      setQuoteError(null);
      setQuoting(false);
      return;
    }
    const request = ++quoteRequest.current;
    setQuoting(true);
    const timer = setTimeout(async () => {
      const response = await fetch('/api/admin/invoices/quote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: quoteKey,
      }).catch(() => null);
      // Ett svar på en äldre offert får inte skriva över en nyare.
      if (request !== quoteRequest.current) return;
      setQuoting(false);
      const data = response ? await response.json().catch(() => ({})) : {};
      if (!response?.ok) {
        setQuote(null);
        setQuoteError(data.error ?? 'Kunde inte räkna fram fakturan.');
        return;
      }
      setQuote(data as ManualQuote);
      setQuoteError(null);
    }, 350);
    return () => clearTimeout(timer);
    // quoteKey bär allt offerten beror på.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quoteKey]);

  const quoteLine = (variantId: number) => quote?.lines.find(line => line.variantId === variantId);

  // ── Skapa ──
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Fakturan som skapades men vars mejl inte gick i väg. Sidan står då kvar
  // med en länk till ordern i stället för att byta sida tyst.
  const [unsent, setUnsent] = useState<number | null>(null);

  const dueDaysNumber = Number(dueDays);
  const dueDaysError =
    !Number.isInteger(dueDaysNumber) ||
    dueDaysNumber < MANUAL_INVOICE_DUE_DAYS_MIN ||
    dueDaysNumber > MANUAL_INVOICE_DUE_DAYS_MAX;
  const missingRecipient = client
    ? [
        !companyName.trim() && 'företagsnamn',
        !orgNumber.trim() && 'organisationsnummer',
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) && 'e-post',
        !line1.trim() && 'gatuadress',
        !postalCode.trim() && 'postnummer',
        !city.trim() && 'ort',
      ].filter((value): value is string => Boolean(value))
    : [];

  const blockers = [
    // Servern nekar med 503, men först efter bekräftelsedialogen. Bättre att
    // säga det innan admin fyllt i allt.
    !commerceEnabled && 'Den egna kassan är avstängd (OWNED_COMMERCE_ENABLED).',
    !bankgiro && !bankAccount && 'Bankgirot är inte inställt (INVOICE_BANKGIRO).',
    !client && 'Välj en kund.',
    missingRecipient.length > 0 && `Fyll i ${missingRecipient.join(', ')}.`,
    !lines.length && 'Lägg till minst en produkt.',
    lineError && 'Ett antal eller pris är ogiltigt.',
    shippingError && 'Fraktbeloppet är ogiltigt.',
    dueDaysError && `Betalningsvillkoret ska vara ${MANUAL_INVOICE_DUE_DAYS_MIN}–${MANUAL_INVOICE_DUE_DAYS_MAX} dagar.`,
    quote && quote.stockProblems.length > 0 && 'Lagret räcker inte för alla rader.',
    // En offert som räknas om får inte skickas: beloppet i bekräftelsen vore fel.
    (quoting || !quote) && lines.length > 0 && !lineError && !shippingError && !quoteError && 'Väntar på beräkningen.',
    quoteError && 'Summan kunde inte räknas fram.',
  ].filter((value): value is string => Boolean(value));

  async function submit() {
    if (submitting || unsent !== null || blockers.length || !quote || !client) return;
    const ok = window.confirm(
      `Skapa och skicka faktura på ${formatMinor(quote.totalMinor, quote.currency)} inkl. moms till ${companyName} (${email})?\n\n` +
        'Lagret reserveras, fakturan skapas som pdf med bankgiro och OCR, och kunden får fakturamejlet direkt.'
    );
    if (!ok) return;
    setSubmitting(true);
    setError(null);
    const result = await adminRequest<{ orderId: number; emailed?: boolean }>('/api/admin/invoices', {
      // Ett svar utan felmeddelande (en timeout, ett 502 från plattformen)
      // säger inte att fakturan saknas: den kan ha skapats innan svaret
      // tappades.
      fallbackError:
        'Fakturan kunde inte skapas, eller så skapades den utan att svaret kom fram. Titta i orderlistan innan du försöker igen.',
      body: {
        clientId: client.id,
        recipient: {
          email,
          companyName,
          organizationNumber: orgNumber,
          address: { line1, line2, postalCode, city },
        },
        reference,
        purchaseOrder,
        lines: payloadLines,
        shipping: payloadShipping,
        daysUntilDue: dueDaysNumber,
        memo,
        note,
      },
    });
    if (!result.ok) {
      setSubmitting(false);
      // Ett nätverksfel betyder inte att fakturan saknas — anropet kan ha
      // gått fram och bara svaret tappats. Ett nytt klick hade då gjort två.
      setError(
        result.status === 0
          ? 'Kunde inte nå servern. Fakturan kan ha skapats ändå. Titta i orderlistan innan du försöker igen.'
          : result.error
      );
      return;
    }
    if (result.data.emailed === false) {
      // Knappen står kvar som låst: fakturan finns, och ett nytt klick hade
      // gjort en till.
      setUnsent(result.data.orderId);
      router.refresh();
      return;
    }
    router.push(`/admin/orders/${result.data.orderId}`);
    router.refresh();
  }

  return (
    <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
      <div className="grid gap-6">
        <Panel title="Kund" meta="Fakturan ställs ut på företaget">
          <div className="grid gap-4">
            {client ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-ctl border border-rule bg-plane px-3 py-2.5">
                <div className="text-[14px]">
                  <span className="font-medium text-ink">{client.name}</span>{' '}
                  <span className="text-ink-3">· kundnr {client.customerNo}</span>{' '}
                  <Link
                    href={`/admin/clients/${client.id}`}
                    target="_blank"
                    rel="noopener"
                    className="text-[12.5px] text-brand-text hover:underline"
                  >
                    Öppna företaget
                  </Link>
                </div>
                <Button
                  type="button"
                  variant="quiet"
                  size="sm"
                  onClick={() => setClient(null)}
                >
                  Byt kund
                </Button>
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                <Label>Sök kund</Label>
                <SearchPicker
                  icon={<Search size={15} aria-hidden />}
                  label="Sök kund"
                  placeholder="Namn, kundnummer, org.nr eller e-post"
                  query={clientQuery}
                  onQuery={setClientQuery}
                  items={clientMatches}
                  itemKey={option => option.id}
                  onPick={chooseClient}
                  renderItem={option => (
                    <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                      <span className="min-w-0 break-words text-ink">
                        {option.name}
                        {option.tags.map(tag => (
                          <span key={tag} className="ml-2 whitespace-nowrap text-[11.5px] text-ink-3">{tag}</span>
                        ))}
                      </span>
                      <span className="whitespace-nowrap font-mono text-[11.5px] text-ink-3">
                        {option.orgNumber ?? 'org.nr saknas'} · {option.customerNo}
                      </span>
                    </span>
                  )}
                >
                  {clientQuery.trim() && clientMatches.length === 0 && (
                    <p className="mt-2 text-[12.5px] text-ink-3">
                      Inget företag matchar.{' '}
                      <Link href="/admin/clients/new" target="_blank" rel="noopener" className="text-brand-text hover:underline">
                        Lägg till företaget
                      </Link>{' '}
                      under Företag (öppnas i ny flik) och ladda sedan om den här sidan.
                    </p>
                  )}
                </SearchPicker>
              </div>
            )}

            {client && (
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Företagsnamn på fakturan" name="companyName" value={companyName} onChange={event => setCompanyName(event.target.value)} required />
                <Field
                  label="Organisationsnummer"
                  name="orgNumber"
                  value={orgNumber}
                  onChange={event => setOrgNumber(event.target.value)}
                  required
                  hint={client.orgNumber ? undefined : 'Saknas på kundkortet — fyll i här.'}
                />
                <label className="flex flex-col gap-1.5 sm:col-span-2">
                  <Label>Skicka fakturan till *</Label>
                  <input
                    type="email"
                    list="manual-invoice-emails"
                    value={email}
                    onChange={event => setEmail(event.target.value)}
                    placeholder="ekonomi@foretag.se"
                    className={clsx(inputClass, 'w-full')}
                  />
                  <datalist id="manual-invoice-emails">
                    {client.emails.map(option => (
                      <option key={option} value={option} />
                    ))}
                  </datalist>
                  <span className="text-[12px] text-ink-3">
                    Förval: kundkortets fakturamejl, annars första kontakten. Fakturan och påminnelserna går hit.
                  </span>
                </label>
                <Field label="Gatuadress" name="line1" value={line1} onChange={event => setLine1(event.target.value)} required />
                <Field label="c/o, våning (valfritt)" name="line2" value={line2} onChange={event => setLine2(event.target.value)} />
                <Field label="Postnummer" name="postalCode" value={postalCode} onChange={event => setPostalCode(event.target.value)} required />
                <Field label="Ort" name="city" value={city} onChange={event => setCity(event.target.value)} required />
                <Field label="Er referens" name="reference" value={reference} onChange={event => setReference(event.target.value)} hint="Personen hos kunden som attesterar." />
                <Field label="Ert ordernr (valfritt)" name="purchaseOrder" value={purchaseOrder} onChange={event => setPurchaseOrder(event.target.value)} hint="Kundens inköpsordernummer eller kostnadsställe." />
              </div>
            )}
          </div>
        </Panel>

        <Panel title="Rader" meta="Priser exkl. moms · lagret reserveras när fakturan skapas" padded={false}>
          <div className="border-b border-rule p-4">
            <SearchPicker
              icon={<Plus size={15} aria-hidden />}
              label="Lägg till produkt"
              placeholder="Lägg till produkt: namn eller SKU"
              query={productQuery}
              onQuery={setProductQuery}
              items={productMatches}
              itemKey={variant => variant.variantId}
              onPick={variant => addVariant(variant.variantId)}
              renderItem={variant => (
                <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                  <span className="min-w-0 break-words text-ink">
                    {variant.title}
                    {variant.options && <span className="text-ink-3"> · {variant.options}</span>}
                    <span className="ml-2 font-mono text-[11.5px] text-ink-3">{variant.sku}</span>
                  </span>
                  <span className="whitespace-nowrap font-mono text-[11.5px] tabular-nums text-ink-3">
                    {formatMinor(variant.listPriceMinor, variant.currency)} ·{' '}
                    {variant.available === null ? 'lager följs ej' : `${Math.max(0, variant.available)} i lager`}
                  </span>
                </span>
              )}
            >
              {productQuery.trim() && productMatches.length === 0 && (
                <p className="mt-2 text-[12.5px] text-ink-3">Ingen produkt matchar.</p>
              )}
            </SearchPicker>
          </div>

          {lines.length === 0 ? (
            <p className="p-4 text-[13.5px] text-ink-3">Inga rader ännu. Sök fram en produkt ovan.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-[13.5px]">
                <thead>
                  <tr className="border-b border-rule text-left">
                    {['Produkt', 'Antal', 'Pris', 'Summa', ''].map(heading => (
                      <th key={heading} className="px-3 py-2 first:pl-4 font-mono text-[10.5px] font-normal uppercase tracking-[0.12em] text-ink-3">
                        {heading}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {lines.map(line => {
                    const variant = variantById.get(line.variantId);
                    const priced = quoteLine(line.variantId);
                    const available = priced?.available ?? variant?.available ?? null;
                    const short = available !== null && Number(line.quantity) > available;
                    const quantityBad = !Number.isInteger(Number(line.quantity)) || Number(line.quantity) < 1;
                    const priceBad = line.ownPrice.trim() !== '' && !(kronorToMinor(line.ownPrice) >= 0);
                    return (
                      <tr key={line.variantId} className="border-b border-rule last:border-0 align-top">
                        <td className="min-w-[160px] py-3 pl-4 pr-3">
                          <div className="text-ink">{variant?.title ?? `Variant ${line.variantId}`}</div>
                          <div className="font-mono text-[11.5px] text-ink-3">
                            {variant?.sku}
                            {variant?.options ? ` · ${variant.options}` : ''}
                          </div>
                          <div className={clsx('mt-1 text-[12px]', short ? 'text-danger' : 'text-ink-3')}>
                            {available === null ? 'Lagret följs inte' : `${Math.max(0, available)} st i lager`}
                            {short && ' — räcker inte'}
                          </div>
                          {variant?.tags.some(tag => tag === 'SAMPLE_ONLY' || tag === 'MTO') && (
                            <div className="mt-1 flex gap-1.5">
                              {variant.tags
                                .filter(tag => tag === 'SAMPLE_ONLY' || tag === 'MTO')
                                .map(tag => (
                                  <Tag key={tag} color="var(--adm-info)">{tag}</Tag>
                                ))}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-3">
                          <input
                            type="number"
                            min="1"
                            step="1"
                            value={line.quantity}
                            onChange={event => updateLine(line.variantId, { quantity: event.target.value })}
                            aria-label="Antal"
                            aria-invalid={quantityBad}
                            className={clsx(inputClass, 'w-24 min-w-24 tabular-nums', quantityBad && 'border-danger')}
                          />
                        </td>
                        <td className="px-3 py-3">
                          <input
                            inputMode="decimal"
                            value={line.ownPrice}
                            onChange={event => updateLine(line.variantId, { ownPrice: event.target.value })}
                            placeholder={priced ? String(priced.catalogUnitMinor / 100).replace('.', ',') : 'kr'}
                            aria-label="Eget styckpris i kronor exkl. moms"
                            aria-invalid={priceBad}
                            className={clsx(inputClass, 'w-28 min-w-28 tabular-nums', priceBad && 'border-danger')}
                          />
                          {/* Katalogens pris står under fältet, så att det syns även när ett eget pris är ifyllt. */}
                          {priced && (
                            <div className="mt-1 whitespace-nowrap text-[11.5px] tabular-nums text-ink-3">
                              katalog {formatMinor(priced.catalogUnitMinor, priced.currency)}
                              {priced.catalogUnitMinor < priced.listPriceMinor &&
                                ` · lista ${formatMinor(priced.listPriceMinor, priced.currency)}`}
                            </div>
                          )}
                        </td>
                        <td className={clsx('whitespace-nowrap px-3 py-3 tabular-nums text-ink transition-opacity', quoting && 'opacity-50')}>
                          {priced ? formatMinor(priced.unitAmountMinor * priced.quantity, priced.currency) : '—'}
                        </td>
                        <td className="px-2 py-3">
                          <Button type="button" variant="quiet" size="sm" onClick={() => removeLine(line.variantId)} aria-label="Ta bort raden">
                            <Trash2 size={14} aria-hidden />
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        <Panel title="Frakt och villkor">
          <div className="grid gap-4">
            <fieldset className="grid gap-2">
              <Label>Frakt</Label>
              <div className="flex flex-wrap gap-x-5 gap-y-2 text-[13.5px] text-ink">
                {([
                  ['rule', 'Enligt fraktregel'],
                  ['manual', 'Ange själv'],
                  ['none', 'Ingen frakt'],
                ] as const).map(([value, label]) => (
                  <label key={value} className="inline-flex items-center gap-2">
                    <input type="radio" name="shippingMode" checked={shippingMode === value} onChange={() => setShippingMode(value)} />
                    {label}
                  </label>
                ))}
              </div>
            </fieldset>
            {shippingMode === 'manual' && (
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Fraktrad på fakturan" name="shippingName" value={shippingName} onChange={event => setShippingName(event.target.value)} />
                <Field
                  label="Fraktbelopp, kr exkl. moms"
                  name="shippingAmount"
                  value={shippingAmount}
                  onChange={event => setShippingAmount(event.target.value)}
                  placeholder="t.ex. 450"
                  error={shippingError && shippingAmount.trim() ? 'Ange ett belopp i kronor, t.ex. 450 eller 450,50.' : undefined}
                />
              </div>
            )}
            <div className="grid gap-4 sm:grid-cols-[160px_1fr]">
              <Field
                label="Betalningsvillkor, dagar"
                name="dueDays"
                type="number"
                min={String(MANUAL_INVOICE_DUE_DAYS_MIN)}
                max={String(MANUAL_INVOICE_DUE_DAYS_MAX)}
                value={dueDays}
                onChange={event => setDueDays(event.target.value)}
                error={dueDaysError ? `${MANUAL_INVOICE_DUE_DAYS_MIN}–${MANUAL_INVOICE_DUE_DAYS_MAX} dagar.` : undefined}
              />
              <label className="flex flex-col gap-1.5">
                <Label>Meddelande på fakturan (valfritt)</Label>
                <textarea
                  rows={2}
                  maxLength={500}
                  value={memo}
                  onChange={event => setMemo(event.target.value)}
                  placeholder="Tomt ger standardtexten: tack för beställningen, varorna är reserverade."
                  className={clsx(inputClass, 'w-full resize-y leading-[1.6]')}
                />
              </label>
            </div>
            <label className="flex flex-col gap-1.5">
              <Label>Intern notering (syns inte för kunden)</Label>
              <textarea rows={2} maxLength={2000} value={note} onChange={event => setNote(event.target.value)} className={clsx(inputClass, 'w-full resize-y leading-[1.6]')} />
            </label>
          </div>
        </Panel>
      </div>

      <div className="grid gap-4 xl:sticky xl:top-6">
        <Panel
          title="Summa"
          meta={
            quoting
              ? 'Räknar…'
              : bankgiro
                ? `Bankgiro ${bankgiro}`
                : bankAccount
                  ? 'Bankkonto'
                  : undefined
          }
        >
          {quote ? (
            <dl
              className={clsx(
                'grid grid-cols-[1fr_auto] gap-x-4 gap-y-1.5 text-[13.5px] transition-opacity',
                quoting && 'opacity-50'
              )}
            >
              <dt className="text-ink-3">Varor</dt>
              <dd className="text-right tabular-nums">{formatMinor(quote.subtotalMinor, quote.currency)}</dd>
              <dt className="text-ink-3">{quote.shipping?.name ?? 'Frakt'}</dt>
              <dd className="text-right tabular-nums">{formatMinor(quote.shipping?.amountMinor ?? 0, quote.currency)}</dd>
              <dt className="text-ink-3">Moms {quote.vatPercent} %</dt>
              <dd className="text-right tabular-nums">{formatMinor(quote.vatMinor, quote.currency)}</dd>
              <dt className="border-t border-rule pt-2 font-medium text-ink">Att betala</dt>
              <dd className="border-t border-rule pt-2 text-right font-medium tabular-nums text-ink">
                {formatMinor(quote.totalMinor, quote.currency)}
              </dd>
              <dt className="text-ink-3">Förfaller</dt>
              <dd className="text-right text-ink-2">{dueDaysError ? '—' : `om ${dueDaysNumber} dagar`}</dd>
            </dl>
          ) : (
            <p className="text-[13.5px] text-ink-3">
              {!lines.length
                ? 'Lägg till rader för att se summan.'
                : quoting
                  ? 'Räknar…'
                  : 'Fyll i antal och priser.'}
            </p>
          )}
        </Panel>

        {quoteError && <ErrorNote>{quoteError}</ErrorNote>}
        {quote && quote.stockProblems.length > 0 && (
          <Notice tone="danger" title="Lagret räcker inte">
            {quote.stockProblems.join(' ')} Fyll på lagret eller minska antalet.
          </Notice>
        )}
        {quote?.lines.some(line => line.priceOverridden) && (
          <Notice tone="info" title="Eget pris">
            {quote.lines.filter(line => line.priceOverridden).length} rad(er) faktureras till eget pris i stället för katalogens.
          </Notice>
        )}
        <ErrorNote>{error}</ErrorNote>
        {unsent !== null && (
          <Notice tone="warn" title="Mejlet skickades inte">
            Fakturan är skapad men mejlet till kunden skickades inte. Skicka det igen från ordern.{' '}
            <Link href={`/admin/orders/${unsent}`} className="font-medium text-ink underline">
              Öppna order #{unsent}
            </Link>
          </Notice>
        )}

        <Button type="button" onClick={submit} disabled={submitting || unsent !== null || blockers.length > 0}>
          {unsent !== null ? 'Fakturan är skapad' : submitting ? 'Skapar fakturan…' : 'Skapa och skicka faktura'}
        </Button>
        {blockers.length > 0 && <p className="text-[12.5px] text-ink-3">{blockers[0]}</p>}
        <p className="text-[12px] leading-[1.6] text-ink-3">
          Fakturan skapas som pdf och mejlas till kunden direkt. Ordern hamnar under Ordrar → Obetalda fakturor och
          följs upp som alla fakturor. Ångra genom att avbeställa ordern — då makuleras fakturan och lagret släpps.
        </p>
      </div>
    </div>
  );
}
