'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Plus } from 'lucide-react';
import { ErrorNote, Field, Select, formValues } from '@/components/admin/Fields';
import { Button, Panel, Tag } from '@/components/admin/ui';
import type { DiscountCodeRow, ShippingRuleRow } from '@/lib/db/schema';
import { formatMinor, toMinor } from '@/lib/money';
import { adminRequest } from '@/lib/adminRequest';

const day = new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeZone: 'Europe/Stockholm' });

/** Kodens villkor i klartext (§4.8): giltighetstid och antal användningar. */
function discountTerms(row: DiscountCodeRow): string {
  const terms: string[] = [];
  if (row.minimumSubtotalMinor > 0) terms.push(`från ${formatMinor(row.minimumSubtotalMinor, row.currency)}`);
  if (row.startsAt) terms.push(`från ${day.format(new Date(row.startsAt))}`);
  // Slutet sparas som nästa dags början, så dagen före är den sista giltiga.
  if (row.endsAt) terms.push(`till och med ${day.format(new Date(new Date(row.endsAt).getTime() - 1))}`);
  if (row.usageLimit !== null) terms.push(`högst ${row.usageLimit} gånger`);
  if (row.usageLimitPerCustomer !== null) terms.push(`högst ${row.usageLimitPerCustomer} per kund`);
  return terms.join(' · ');
}

export default function CommerceSettings({ discounts, shippingRules }: {
  discounts: DiscountCodeRow[];
  shippingRules: ShippingRuleRow[];
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Typen styr värdefältet: hela procent, kronor, eller inget värde alls.
  const [kind, setKind] = useState('percentage');

  async function submit(event: React.FormEvent<HTMLFormElement>, endpoint: string, transform: (values: Record<string, string>) => object) {
    event.preventDefault();
    if (busy) return;
    // React nollar currentTarget när händelsen är avklarad, långt innan svaret
    // kommer. Förr föll reset() på det efter att raden sparats: sidan
    // uppdaterades inte, och nästa klick gjorde en dubblett (plan.md, K3).
    const form = event.currentTarget;
    setBusy(true);
    setError(null);
    const result = await adminRequest(endpoint, { body: transform(formValues(form)), fallbackError: 'Kunde inte spara.' });
    setBusy(false);
    if (!result.ok) return setError(result.error);
    form.reset();
    router.refresh();
  }

  async function toggle(endpoint: string, active: boolean) {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await adminRequest(endpoint, { method: 'PATCH', body: { active }, fallbackError: 'Kunde inte ändra status.' });
    setBusy(false);
    if (!result.ok) setError(result.error);
    else router.refresh();
  }

  return (
    <div className="grid gap-6">
      <Panel title="Rabattkoder" accent="var(--adm-warn)" meta={`${discounts.length} koder`}>
        <ul className="divide-y divide-grid">
          {discounts.map(row => (
            <li key={row.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-3 text-sm">
              <strong className="font-mono text-ink">{row.code}</strong>
              <span className="text-ink-2">{row.title}</span>
              <span className="text-xs text-ink-3">
                {row.kind === 'percentage' ? `${row.value} %` : row.kind === 'fixed_amount' ? formatMinor(row.value, row.currency) : 'fri frakt'}
              </span>
              {discountTerms(row) && <span className="text-xs text-ink-3">{discountTerms(row)}</span>}
              <Tag color={row.active ? 'var(--adm-ok)' : 'var(--viz-ink-3)'}>
                {row.active ? 'Aktiv' : 'Inaktiv'}
              </Tag>
              <Button className="ml-auto" variant="secondary" size="sm" disabled={busy} onClick={() => toggle(`/api/admin/discounts/${row.id}`, !row.active)}>
                {row.active ? 'Inaktivera' : 'Aktivera'}
              </Button>
            </li>
          ))}
        </ul>
        <form className="grid grid-cols-2 gap-4 max-[600px]:grid-cols-1" onSubmit={event => submit(event, '/api/admin/discounts', values => ({
          code: values.code, title: values.title, kind: values.kind,
          value: values.kind === 'fixed_amount' ? toMinor(values.value) : Number(values.value || 0),
          minimumSubtotalMinor: toMinor(values.minimumSubtotal || '0'), currency: 'sek', active: true,
          startsAt: values.startsAt || null, endsAt: values.endsAt || null,
          usageLimit: values.usageLimit || null, usageLimitPerCustomer: values.usageLimitPerCustomer || null,
        }))}>
          <Field label="Kod" name="code" required />
          <Field label="Namn" name="title" required />
          <Select label="Typ" name="kind" required value={kind} onChange={setKind} options={['percentage', 'fixed_amount', 'free_shipping']} labels={{ percentage: 'Procent', fixed_amount: 'Fast belopp', free_shipping: 'Fri frakt' }} />
          {/* Servern tar bara hela procent. Fältet stegar därför i heltal för
              procent och i ören för kronor, och finns inte för fri frakt. */}
          {kind === 'percentage' && <Field label="Procent (1–100)" name="value" type="number" step="1" min="1" max="100" required />}
          {kind === 'fixed_amount' && <Field label="Belopp (kr)" name="value" type="number" step="0.01" min="0.01" required />}
          <Field label="Minsta order (kr)" name="minimumSubtotal" type="number" step="0.01" min="0" defaultValue="0" />
          <Field label="Giltig från" name="startsAt" type="date" hint="Tomt: gäller direkt." />
          <Field label="Giltig till och med" name="endsAt" type="date" hint="Tomt: inget slutdatum." />
          <Field label="Antal användningar totalt" name="usageLimit" type="number" step="1" min="1" hint="Tomt: ingen gräns." />
          <Field label="Antal användningar per kund" name="usageLimitPerCustomer" type="number" step="1" min="1" hint="Tomt: ingen gräns. Kräver att köparen är inloggad." />
          <Button type="submit" className="self-end" disabled={busy}>
            <Plus size={16} strokeWidth={2} aria-hidden />
            Skapa rabattkod
          </Button>
        </form>
      </Panel>

      <Panel title="Fraktregler" accent="var(--viz-s2)" meta={`${shippingRules.length} regler`}>
        <ul className="divide-y divide-grid">
          {shippingRules.map(row => (
            <li key={row.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-3 text-sm">
              <strong className="text-ink">{row.name}</strong>
              <span className="text-ink-2">{row.countryCodes.join(', ')}</span>
              <span className="font-mono tabular-nums text-ink">{formatMinor(row.priceMinor, row.currency)}</span>
              <span className="text-xs text-ink-3">prioritet {row.priority} (lägre väljs först)</span>
              <Tag color={row.active ? 'var(--adm-ok)' : 'var(--viz-ink-3)'}>
                {row.active ? 'Aktiv' : 'Inaktiv'}
              </Tag>
              <Button className="ml-auto" variant="secondary" size="sm" disabled={busy} onClick={() => toggle(`/api/admin/shipping/${row.id}`, !row.active)}>
                {row.active ? 'Inaktivera' : 'Aktivera'}
              </Button>
            </li>
          ))}
        </ul>
        <form className="grid grid-cols-2 gap-4 max-[600px]:grid-cols-1" onSubmit={event => submit(event, '/api/admin/shipping', values => ({
          name: values.name, countryCodes: values.countryCodes, priceMinor: toMinor(values.price),
          freeAboveMinor: values.freeAbove ? toMinor(values.freeAbove) : null,
          minimumSubtotalMinor: 0, currency: 'sek', priority: Number(values.priority || 0), active: true,
        }))}>
          <Field label="Namn" name="name" required />
          <Field label="Länder" name="countryCodes" defaultValue="SE" />
          <Field label="Pris (kr)" name="price" type="number" step="0.01" defaultValue="0" />
          <Field label="Fri över (kr)" name="freeAbove" type="number" step="0.01" />
          <Field label="Prioritet (lägre först)" name="priority" type="number" defaultValue="0" />
          <Button type="submit" className="self-end" disabled={busy}>
            <Plus size={16} strokeWidth={2} aria-hidden />
            Skapa fraktregel
          </Button>
        </form>
      </Panel>
      <ErrorNote>{error}</ErrorNote>
    </div>
  );
}
