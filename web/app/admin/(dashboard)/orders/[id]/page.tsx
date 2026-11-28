import { Fragment } from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import OrderActions from '@/components/admin/OrderActions';
import Comments from '@/components/admin/Comments';
import { listComments } from '@/lib/adminComments';
import InvoicePaymentPanel, { type InvoiceSummary } from '@/components/admin/InvoicePaymentPanel';
import { invoicePaymentDetailsOrNull, ocrForOrder } from '@/lib/invoicePayment';
import { invoicesForOrder } from '@/lib/invoicesDb';
import { Tag } from '@/components/admin/ui';
import { getOrderById } from '@/lib/ordersDb';
import { formatMinor } from '@/lib/money';
import { fulfillmentStatusLabel, orderEventLabel, orderStatusLabel, paymentStatusLabel } from '@/lib/adminLabels';

export const dynamic = 'force-dynamic';

const stockholmDay = (date: Date) =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm' }).format(date);

/** Orderns faktura som panelen visar den: den gällande, annars den senaste. */
async function invoiceSummary(orderId: number, paid: boolean): Promise<InvoiceSummary | null> {
  const all = await invoicesForOrder(orderId);
  const invoice = all.filter(row => row.kind === 'invoice' && !row.voidedAt).at(-1)
    ?? all.filter(row => row.kind === 'invoice').at(-1);
  if (!invoice) return null;
  return {
    number: String(invoice.number),
    status: invoice.voidedAt ? 'void' : paid ? 'paid' : 'open',
    dueDate: invoice.dueOn,
    amountRemainingMinor: paid || invoice.voidedAt ? 0 : invoice.totalMinor,
    pdfUrl: `/api/admin/invoices/${invoice.number}/pdf`,
  };
}
export default async function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  const order = Number.isInteger(id) ? await getOrderById(id) : null;
  if (!order) notFound();
  const comments = await listComments('order', order.id);
  // Alla orderns fakturor, också kreditfakturor och makulerade. Förr gick
  // en kreditfaktura inte att öppna någonstans i admin (plan.md, F13).
  const allInvoices = await invoicesForOrder(order.id);
  const invoice = order.paymentMethod === 'invoice'
    ? await invoiceSummary(order.id, ['paid', 'partially_refunded', 'refunded'].includes(order.paymentStatus))
    : null;
  // Bara krediteringar som faktiskt gått igenom (eller är på väg) vänder moms.
  const refundedTaxMinor = order.refunds
    .filter(refund => refund.status === 'pending' || refund.status === 'succeeded')
    .reduce((sum, refund) => sum + refund.taxMinor, 0);
  return (
    <>
      <header className="border-t-2 pt-5" style={{ borderColor: 'var(--viz-ink)' }}>
        <p className="flex items-center gap-2 font-mono text-xs uppercase" style={{ color: 'var(--viz-ink-3)' }}>
          <span>Order #{order.id} · {paymentStatusLabel(order.paymentStatus)} · {fulfillmentStatusLabel(order.fulfillmentStatus)} · {orderStatusLabel(order.status)}</span>
          {order.testMode && <Tag color="var(--adm-warn)">TEST</Tag>}
        </p>
        <h1 className="mt-2 font-heading text-4xl">{order.customerName ?? order.email ?? 'Okänd kund'}</h1>
        <p className="mt-2 text-sm">
          {order.clientId ? (
            <Link href={`/admin/clients/${order.clientId}`} className="text-brand-text hover:underline">
              Öppna kund
            </Link>
          ) : (
            order.email
          )}{' '}
          · {formatMinor(order.totalMinor, order.currency)}
        </p>
      </header>
      <section>
        <h2 className="mb-3 font-heading text-xl">Orderrader</h2>
        <ul className="divide-y" style={{ borderColor: 'var(--viz-rule)' }}>{order.items.map(item => (
          <li key={item.id} className="flex justify-between py-3 text-sm"><span>{item.quantity} × {item.title}</span><span>{formatMinor(item.unitAmountMinor * item.quantity, order.currency)}</span></li>
        ))}</ul>
        <dl className="ml-auto mt-4 grid max-w-sm grid-cols-2 gap-2 text-sm">
          <dt>Delsumma</dt><dd className="text-right">{formatMinor(order.subtotalMinor, order.currency)}</dd>
          <dt>Rabatt</dt><dd className="text-right">−{formatMinor(order.discountMinor, order.currency)}</dd>
          <dt>Frakt</dt><dd className="text-right">{formatMinor(order.shippingMinor, order.currency)}</dd>
          {/* Satsen och läget står på ordern, inte i en miljövariabel: en order
              från i fjol ska gå att stämma av mot det som faktiskt debiterades. */}
          <dt>
            Moms
            {order.vatBps !== null && ` ${order.vatBps / 100} %`}
            {order.vatMode === 'automatic' && ' (Stripe Tax)'}
          </dt>
          <dd className="text-right">{formatMinor(order.taxMinor, order.currency)}</dd>
          <dt className="font-medium">Totalt</dt>
          <dd className="text-right font-medium">{formatMinor(order.totalMinor, order.currency)}</dd>
          <dt>Återbetalt</dt>
          <dd className="text-right">
            {formatMinor(order.refundedMinor, order.currency)}
            {refundedTaxMinor > 0 && (
              <span className="block text-xs" style={{ color: 'var(--viz-ink-3)' }}>
                varav moms {formatMinor(refundedTaxMinor, order.currency)}
              </span>
            )}
          </dd>
        </dl>
        {(order.taxIdValue || order.billingAddress || order.shippingAddress) && (
          <dl className="ml-auto mt-4 grid max-w-sm grid-cols-2 gap-2 text-sm">
            {order.taxIdValue && (
              <>
                <dt>Org-/VAT-nr</dt>
                <dd className="text-right">
                  {order.taxIdValue}
                  {order.taxIdType && (
                    <span className="block text-xs" style={{ color: 'var(--viz-ink-3)' }}>
                      {order.taxIdType}
                    </span>
                  )}
                </dd>
              </>
            )}
            {/* Leveransadressen kan vara en annan än fakturaadressen (§7.5),
                och det är den varorna ska till. */}
            {([['Fakturaadress', order.billingAddress], ['Leveransadress', order.shippingAddress]] as const).map(
              ([label, address]) =>
                address && (
                  <Fragment key={label}>
                    <dt>{label}</dt>
                    <dd className="text-right">
                      {[
                        address.line1,
                        address.line2,
                        [address.postal_code, address.city].filter(Boolean).join(' '),
                        address.country,
                      ]
                        .filter(Boolean)
                        .join(', ')}
                    </dd>
                  </Fragment>
                )
            )}
          </dl>
        )}
      </section>
      {order.paymentMethod === 'invoice' && (() => {
        const payment = invoicePaymentDetailsOrNull();
        const bank = payment?.bankAccount;
        return (
          <InvoicePaymentPanel
            order={order}
            invoice={invoice}
            ocr={ocrForOrder(order.id)}
            bankgiro={payment?.bankgiro ?? null}
            bankAccount={bank ? `${bank.bank ? `${bank.bank}, ` : ''}${bank.clearing}-${bank.account}` : null}
            today={stockholmDay(new Date())}
          />
        );
      })()}
      {allInvoices.length > 0 && (
        <section>
          <h2 className="mb-3 font-heading text-xl">Fakturor</h2>
          <ul className="grid gap-2 text-sm">
            {allInvoices.map(row => (
              <li key={row.id}>
                <a href={`/api/admin/invoices/${row.number}/pdf`} target="_blank" rel="noreferrer" className="text-brand-text hover:underline">
                  {row.kind === 'credit' ? 'Kreditfaktura' : 'Faktura'} {row.number}
                </a>
                {' · '}{stockholmDay(row.createdAt)} · {formatMinor(row.kind === 'credit' ? -row.totalMinor : row.totalMinor, row.currency)}
                {row.voidedAt && ' · makulerad'}
              </li>
            ))}
          </ul>
        </section>
      )}
      {/* Det admin skrev när pengar gick tillbaka eller något skickades. Förr
          sparades det men visades ingenstans (plan.md, F7). */}
      {(order.refunds.length > 0 || order.fulfillments.length > 0) && (
        <section>
          <h2 className="mb-3 font-heading text-xl">Återbetalningar och leveranser</h2>
          <ul className="grid gap-2 text-sm">
            {order.refunds.map(refund => (
              <li key={`r${refund.id}`}>
                {stockholmDay(refund.createdAt)} · Återbetalning {formatMinor(refund.amountMinor, refund.currency)}
                {refund.status !== 'succeeded' && ` (${refund.status === 'pending' ? 'väntar' : 'misslyckad'})`} · {refund.actor}
                {refund.note && <span className="block" style={{ color: 'var(--viz-ink-3)' }}>{refund.note}</span>}
              </li>
            ))}
            {order.fulfillments.map(fulfillment => (
              <li key={`f${fulfillment.id}`}>
                {stockholmDay(fulfillment.createdAt)} · Leverans
                {fulfillment.carrier && ` med ${fulfillment.carrier}`}
                {fulfillment.trackingNumber && ` (${fulfillment.trackingNumber})`} · {fulfillment.createdBy}
                {fulfillment.note && <span className="block" style={{ color: 'var(--viz-ink-3)' }}>{fulfillment.note}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
      <OrderActions order={order} />
      <Comments subject="order" subjectId={order.id} comments={comments} />
      <section><h2 className="mb-3 font-heading text-xl">Historik</h2><ul className="grid gap-2 text-sm">{order.events.map(event => (
        <li key={event.id}>
          {event.createdAt.toLocaleString('sv-SE', { timeZone: 'Europe/Stockholm' })} · {orderEventLabel(event.kind)} · {event.actor}
          {/* Skälet admin angav, t.ex. varför ordern pausades. */}
          {typeof event.detail?.note === 'string' && event.detail.note && (
            <span className="block" style={{ color: 'var(--viz-ink-3)' }}>{event.detail.note}</span>
          )}
        </li>
      ))}</ul></section>
    </>
  );
}
