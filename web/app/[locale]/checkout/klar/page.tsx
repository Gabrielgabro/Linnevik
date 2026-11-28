/**
 * Kvittosidan efter en genomförd betalning.
 *
 * En fakturaorder visas bara för företagets inloggade webbkonton.
 *
 * Ordern läses ur vår databas, inte ur Stripe. Statusen sätts av webhooken —
 * den här sidan bekräftar bara, den beslutar ingenting. En kund som stänger
 * fliken innan sidan laddats har ändå en betald order.
 */

import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { LocaleLink } from '@/components/LocaleLink';
import { getOrderBySession } from '@/lib/ordersDb';
import { normalizeLocale, getTranslations } from '@/lib/i18n';
import { invoicePaymentDetailsOrNull, ocrForOrder } from '@/lib/invoicePayment';
import { checkoutCompleteState } from '@/lib/checkoutComplete';
import { currentCustomerMaySeeOrder } from '@/lib/customerAccount';
import RefreshWhilePending from './RefreshWhilePending';

type Props = {
    params: Promise<{ locale: string }>;
    searchParams: Promise<{ session_id?: string }>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
    const t = getTranslations(normalizeLocale((await params).locale));
    return {
        title: `${t.checkout.complete.title.replace(/!$/, '')} | Linnevik`,
        // Kvitton ska aldrig hamna i ett sökindex.
        robots: { index: false, follow: false },
    };
}

function formatAmount(minor: number, currency: string, locale: string) {
    return new Intl.NumberFormat(locale === 'en' ? 'en-GB' : 'sv-SE', {
        style: 'currency',
        currency: currency.toUpperCase(),
    }).format(minor / 100);
}

export default async function CheckoutCompletePage({ params, searchParams }: Props) {
    const { locale: localeParam } = await params;
    const locale = normalizeLocale(localeParam);
    const t = getTranslations(locale);
    const { session_id: sessionId } = await searchParams;
    if (!sessionId) notFound();

    const order = await getOrderBySession(sessionId);
    if (!order) notFound();
    // En kortorders referens är Stripes sessions-id, som ingen kan gissa. En
    // fakturaorders referens är fakturanumret (`faktura_12`), och numren är en
    // obruten serie (§9.5): utan kontrollen gick varje fakturaorder att läsa
    // genom att räkna uppåt. Den som köper på faktura är alltid inloggad
    // (§7.1), så sidan visas bara för företagets egna webbkonton. Någon annans
    // order svarar som en okänd.
    if (order.paymentMethod === 'invoice' && !(await currentCustomerMaySeeOrder(order))) notFound();

    // Betalningens läge, inte orderns: en betald order med lagerundantag
    // eller tvist är betald för kunden (§6.4).
    const state = checkoutCompleteState(order);
    const copy = t.checkout.complete;
    const heading = {
        paid: [copy.title, copy.body],
        invoice: [copy.invoiceTitle, copy.invoiceBody],
        pending: [copy.pendingTitle, copy.pendingBody],
        failed: [copy.failedTitle, copy.failedBody],
        cancelled: [copy.cancelledTitle, copy.cancelledBody],
    }[state];
    const showTotals = state === 'paid' || state === 'invoice';
    // En företagskund som just lagt en fakturaorder ska kunna lägga upp
    // betalningen direkt härifrån, utan att leta upp mejlet.
    const invoicePayment = state === 'invoice' ? invoicePaymentDetailsOrNull() : null;
    const bankAccount = invoicePayment?.bankAccount;

    return (
        <main className="min-h-screen bg-white dark:bg-[#111827]">
            <div className="max-w-2xl mx-auto px-6 pt-32 pb-16">
                <h1 className="text-3xl font-semibold text-primary">{heading[0]}</h1>
                <p className="mt-3 text-gray-600 dark:text-gray-300">{heading[1]}</p>
                {state === 'pending' && <RefreshWhilePending slowText={copy.pendingSlow} />}

                <div className="mt-8 rounded-2xl border border-gray-200 dark:border-gray-700 p-6">
                    <p className="text-sm text-gray-500 dark:text-gray-400">
                        {t.checkout.complete.orderNumber}
                    </p>
                    <p className="text-lg font-semibold text-primary">#{order.id}</p>

                    <ul className="mt-6 space-y-3">
                        {order.items.map(item => (
                            <li key={item.id} className="flex justify-between gap-4 text-sm">
                                <span className="text-gray-700 dark:text-gray-200">
                                    {item.title} × {item.quantity}
                                </span>
                                <span className="text-gray-900 dark:text-gray-100 whitespace-nowrap">
                                    {formatAmount(item.unitAmountMinor * item.quantity, order.currency, locale)}
                                </span>
                            </li>
                        ))}
                    </ul>

                    {showTotals && (
                        <div className="mt-6 pt-4 border-t border-gray-200 dark:border-gray-700 space-y-1 text-sm">
                            <div className="flex justify-between text-gray-600 dark:text-gray-300">
                                <span>{t.checkout.complete.vat}</span>
                                <span>{formatAmount(order.taxMinor, order.currency, locale)}</span>
                            </div>
                            <div className="flex justify-between text-base font-semibold text-primary">
                                <span>{t.checkout.complete.total}</span>
                                <span>{formatAmount(order.totalMinor, order.currency, locale)}</span>
                            </div>
                        </div>
                    )}
                </div>

                {invoicePayment && (
                    <div className="mt-6 rounded-2xl border border-gray-200 dark:border-gray-700 p-6">
                        <p className="text-sm font-semibold text-primary">{t.checkout.complete.invoicePaymentTitle}</p>
                        <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
                            {invoicePayment.bankgiro && (
                                <>
                                    <dt className="text-gray-500 dark:text-gray-400">{t.checkout.complete.bankgiro}</dt>
                                    <dd className="font-mono text-gray-900 dark:text-gray-100">{invoicePayment.bankgiro}</dd>
                                </>
                            )}
                            {bankAccount && (
                                <>
                                    <dt className="text-gray-500 dark:text-gray-400">{t.checkout.complete.bankAccount}</dt>
                                    <dd className="font-mono text-gray-900 dark:text-gray-100">
                                        {bankAccount.bank ? `${bankAccount.bank}, ` : ''}
                                        {bankAccount.clearing}-{bankAccount.account}
                                    </dd>
                                </>
                            )}
                            <dt className="text-gray-500 dark:text-gray-400">{t.checkout.complete.ocr}</dt>
                            <dd className="font-mono text-gray-900 dark:text-gray-100">{ocrForOrder(order.id)}</dd>
                            <dt className="text-gray-500 dark:text-gray-400">{t.checkout.complete.amountDue}</dt>
                            <dd className="text-gray-900 dark:text-gray-100">
                                {formatAmount(order.totalMinor, order.currency, locale)}
                            </dd>
                        </dl>
                        <p className="mt-4 text-sm text-gray-600 dark:text-gray-300">
                            {t.checkout.complete.invoicePaymentHint}
                        </p>
                    </div>
                )}

                <LocaleLink
                    href="/collections"
                    className="mt-8 inline-block text-sm text-accent hover:underline"
                >
                    {t.cart.summary.continueShopping}
                </LocaleLink>
            </div>
        </main>
    );
}
