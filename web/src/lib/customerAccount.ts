import { cookies } from 'next/headers';
import { asc, sql, eq, desc, inArray, or } from 'drizzle-orm';
import { getDb } from '@/lib/db';
import { customers, invoices, orders, orderItems } from '@/lib/db/schema';
import { normalizeAddress } from '@/lib/companyProfile';
import { readCustomerSessionValue, CUSTOMER_SESSION_COOKIE } from '@/lib/customerSession';

type CustomerAddress = Record<string, string | null>;

type CurrentCustomer = {
    id: string;
    source: 'owned';
    email: string;
    firstName: string | null;
    lastName: string | null;
    vatNumber?: string;
    company: string | null;
    billingAddress: CustomerAddress | null;
    customerNo: string | null;
    stripeCustomerId: string | null;
    status: string;
};

/**
 * The owned magic-link session is the only customer authentication source.
 */
async function getCurrentCustomerFromMagicLinkSession(): Promise<CurrentCustomer | null> {
    const cookieStore = await cookies();
    const customerId = await readCustomerSessionValue(cookieStore.get(CUSTOMER_SESSION_COOKIE)?.value);
    if (!customerId) return null;

    try {
        const db = getDb();
        // Företagsposten läses med, inte bara webbkontot: företagsnamn,
        // organisationsnummer och faktureringsadress ägs av `clients`, och det
        // är dem kassan förifyller och fakturan ställs ut på. Webbkontots egna
        // kolumner ligger kvar som reserv för konton vars företagspost ännu
        // inte har fyllts i.
        const result = await db.execute(sql`
            select c.email, c.first_name, c.last_name, c.company, c.tax_id,
                   c.default_billing_address, c.customer_no, c.stripe_customer_id, c.status,
                   cl.name as client_name, cl.org_number,
                   cl.address_line1, cl.address_line2, cl.postal_code, cl.city, cl.country
            from customers c
            left join clients cl on cl.id = c.client_id
            where c.id = ${customerId} and c.status = 'active' limit 1
        `);
        const row = result.rows[0] as
            | {
                  email: string;
                  first_name: string | null;
                  last_name: string | null;
                  tax_id: string | null;
                  company: string | null;
                  default_billing_address: CustomerAddress | null;
                  customer_no: string | null;
                  stripe_customer_id: string | null;
                  status: string;
                  client_name: string | null;
                  org_number: string | null;
                  address_line1: string | null;
                  address_line2: string | null;
                  postal_code: string | null;
                  city: string | null;
                  country: string | null;
              }
            | undefined;
        // Ett inaktivt webbkonto är inte inloggat (§11.9), även om det har en
        // giltig session sedan tidigare. Det ser ut som utloggat överallt.
        if (!row) return null;

        const clientAddress = normalizeAddress({
            line1: row.address_line1,
            line2: row.address_line2,
            postal_code: row.postal_code,
            city: row.city,
            country: row.country,
        });

        return {
            id: String(customerId),
            source: 'owned',
            email: row.email,
            firstName: row.first_name,
            lastName: row.last_name,
            vatNumber: row.org_number || undefined,
            company: row.client_name || row.company,
            billingAddress: clientAddress ?? normalizeAddress(row.default_billing_address),
            customerNo: row.customer_no,
            stripeCustomerId: row.stripe_customer_id,
            status: row.status,
        };
    } catch (error) {
        console.error('[customerAccount] Failed to load magic-link customer', error);
        return null;
    }
}

export async function getCurrentCustomerFromCookies(): Promise<CurrentCustomer | null> {
    return getCurrentCustomerFromMagicLinkSession();
}

/**
 * Sant när den inloggade får se ordern: den är hens egen eller företagets.
 * Samma urval som orderlistan under Mina sidor (`getOwnedCustomerOrders`).
 */
export async function currentCustomerMaySeeOrder(order: {
    customerId: number | null;
    clientId: number | null;
}): Promise<boolean> {
    const session = await getCurrentCustomerFromCookies();
    if (!session) return false;
    const customerId = Number(session.id);
    if (order.customerId === customerId) return true;
    if (order.clientId === null) return false;
    const [account] = await getDb()
        .select({ clientId: customers.clientId })
        .from(customers)
        .where(eq(customers.id, customerId))
        .limit(1);
    return account?.clientId === order.clientId;
}

/**
 * Sant när kakan tillhör ett webbkonto som inte är aktivt (§11.9). Sessionen
 * räknar ett sådant konto som utloggat, och kassan såg det därför som en gäst
 * som fick betala med kort (plan.md, H4).
 */
export async function sessionAccountIsInactive(): Promise<boolean> {
    const cookieStore = await cookies();
    const customerId = await readCustomerSessionValue(cookieStore.get(CUSTOMER_SESSION_COOKIE)?.value);
    if (!customerId) return false;
    const result = await getDb().execute(sql`
        select 1 from customers where id = ${customerId} and status <> 'active' limit 1
    `);
    return result.rows.length > 0;
}

/**
 * Kundens vy av en order är inte samma sak som våra tre interna kolumner.
 * `status`, `payment_status` och `fulfillment_status` beskriver olika saker och
 * kan peka åt varsitt håll — en makulerad order kan fortfarande stå som
 * 'unfulfilled'. Kunden ska se ett enda tillstånd, och det viktigaste vinner:
 * makulerad före återbetald före leverans före betalning.
 */
export type CustomerOrderStatus =
    | 'cancelled'
    | 'refunded'
    | 'partially_refunded'
    | 'delivered'
    | 'partially_delivered'
    | 'processing'
    | 'awaiting_payment'
    | 'attention';

export function resolveCustomerOrderStatus(order: {
    status: string;
    paymentStatus: string;
    fulfillmentStatus: string;
}): CustomerOrderStatus {
    if (['cancelled', 'failed', 'expired'].includes(order.status)) return 'cancelled';
    if (order.paymentStatus === 'refunded') return 'refunded';
    if (order.paymentStatus === 'partially_refunded') return 'partially_refunded';
    // Betald men blockerad hos oss (lagerbrist, tvist): kunden ska inte tro att
    // paketet är på väg, men detaljerna hör hemma i ett mejl, inte i en badge.
    if (['stock_exception', 'disputed', 'on_hold'].includes(order.status)) return 'attention';
    if (order.fulfillmentStatus === 'fulfilled') return 'delivered';
    if (order.fulfillmentStatus === 'partial') return 'partially_delivered';
    if (['paid', 'closed'].includes(order.status) || order.paymentStatus === 'paid') return 'processing';
    return 'awaiting_payment';
}

export type CustomerOrder = {
    id: string;
    number: number;
    processedAt: string;
    financialStatus: string;
    fulfillmentStatus: string;
    customerStatus: CustomerOrderStatus;
    totalPrice: { amount: string; currencyCode: string };
    /** Fakturor och kreditfakturor på ordern, att ladda ned som pdf (§9.6). */
    invoices: { number: number; kind: 'invoice' | 'credit'; voided: boolean }[];
    lineItems: {
        edges: {
            node: {
                title: string;
                quantity: number;
                image: { url: string; altText: string | null } | null;
                variant: { price: { amount: string; currencyCode: string } } | null;
            };
        }[];
    };
};

/**
 * Ordrar för en kund som loggat in via e-postlänken — läses direkt ur den
 * egna `orders`-tabellen. Resultatet behåller det kontrakt som AccountClient
 * redan använder, vilket håller databasformen utanför UI-komponenten.
 */
async function getOwnedCustomerOrders(customerId: number, limit: number): Promise<CustomerOrder[]> {
    const db = getDb();
    // Köparen är företaget. Företagets ordrar visas, också de admin har
    // fakturerat för hand, som inte har något webbkonto (§9.6). Förr syntes
    // bara personens egna, fast pdf:en gick att hämta för hela företaget
    // (plan.md, H9).
    const [account] = await db
        .select({ clientId: customers.clientId })
        .from(customers)
        .where(eq(customers.id, customerId))
        .limit(1);
    const orderRows = await db
        .select()
        .from(orders)
        .where(
            account
                ? or(eq(orders.customerId, customerId), eq(orders.clientId, account.clientId))
                : eq(orders.customerId, customerId)
        )
        .orderBy(desc(orders.createdAt))
        .limit(limit);
    if (orderRows.length === 0) return [];

    const itemRows = await db
        .select()
        .from(orderItems)
        .where(inArray(orderItems.orderId, orderRows.map(order => order.id)));
    const invoiceRows = await db
        .select({ orderId: invoices.orderId, number: invoices.number, kind: invoices.kind, voidedAt: invoices.voidedAt })
        .from(invoices)
        .where(inArray(invoices.orderId, orderRows.map(order => order.id)))
        .orderBy(asc(invoices.number));

    return orderRows.map(order => {
        const currency = order.currency.toUpperCase();
        return {
            id: String(order.id),
            number: order.id,
            processedAt: order.createdAt.toISOString(),
            financialStatus: order.paymentStatus,
            fulfillmentStatus: order.fulfillmentStatus,
            customerStatus: resolveCustomerOrderStatus(order),
            totalPrice: { amount: (order.totalMinor / 100).toFixed(2), currencyCode: currency },
            invoices: invoiceRows
                .filter(row => row.orderId === order.id)
                .map(row => ({ number: row.number, kind: row.kind, voided: row.voidedAt !== null })),
            lineItems: {
                edges: itemRows
                    .filter(item => item.orderId === order.id)
                    .map(item => ({
                        node: {
                            title: item.title,
                            quantity: item.quantity,
                            image: null,
                            variant: { price: { amount: (item.unitAmountMinor / 100).toFixed(2), currencyCode: currency } },
                        },
                    })),
            },
        };
    });
}

export async function getCustomerOrders(limit = 10): Promise<CustomerOrder[]> {
    const cookieStore = await cookies();
    const magicLinkCustomerId = await readCustomerSessionValue(cookieStore.get(CUSTOMER_SESSION_COOKIE)?.value);
    if (magicLinkCustomerId) {
        try {
            return await getOwnedCustomerOrders(magicLinkCustomerId, limit);
        } catch (error) {
            console.error('[customerAccount] Failed to load owned orders', error);
            return [];
        }
    }

    return [];
}
