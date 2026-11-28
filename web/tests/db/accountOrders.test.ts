/**
 * §9.6: kunden laddar ned sina fakturor under Mina sidor. Köparen är
 * företaget, så en faktura admin gjort för hand till företaget syns också,
 * fast den inte har något webbkonto (plan.md, H9).
 */

import { beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';

const cookieJar = new Map<string, string>();
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (cookieJar.has(name) ? { name, value: cookieJar.get(name)! } : undefined),
  }),
  headers: async () => new Headers(),
}));
vi.mock('@/lib/mailer', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/mailer')>()),
  mailConfigured: () => true,
  sendEmail: vi.fn(async () => ({ success: true, messageId: 'test' })),
}));

import { getDb } from '@/lib/db';
import { customers } from '@/lib/db/schema';
import { registerCustomer } from '@/lib/commerceOperations';
import { getCustomerOrders } from '@/lib/customerAccount';
import { createCustomerSessionValue, CUSTOMER_SESSION_COOKIE } from '@/lib/customerSession';
import { createManualInvoice } from '@/lib/manualInvoice';
import { createProduct, createVariant } from '@/lib/productsDb';

let variantId: number;

beforeAll(async () => {
  process.env.INVOICE_BANKGIRO = '5673-8776';
  process.env.CUSTOMER_SESSION_SECRET ??= 'test-secret-test-secret-test-secret';
  const product = await createProduct({ title: `Mina sidor ${Date.now()}`, status: 'active' });
  const variant = await createVariant(product.id, {
    sku: `MIN-${Date.now()}`,
    priceMinor: 10_000,
    inventoryTracked: false,
    availableForSale: true,
    optionValues: [{ name: 'Storlek', value: 'En' }],
  });
  variantId = variant.id;
});

/** Ett giltigt org-nummer som inget annat test använder. */
function uniqueOrgNumber(): string {
  const body = `559${String(Date.now()).slice(-6)}`;
  let sum = 0;
  for (let i = 0; i < body.length; i += 1) {
    let digit = Number(body[i]) * (i % 2 === 0 ? 2 : 1);
    if (digit > 9) digit -= 9;
    sum += digit;
  }
  return `${body}${(10 - (sum % 10)) % 10}`;
}

describe('Mina sidor', () => {
  it('visar en manuell faktura till företaget', async () => {
    const email = `minasidor-${Date.now()}@foretag.test`;
    const org = uniqueOrgNumber();
    await registerCustomer({
      email,
      firstName: 'Mia',
      lastName: 'Sida',
      taxId: org,
      companyName: 'Minasidor AB',
      address: { line1: 'Gatan 2', line2: null, postal_code: '111 22', city: 'Stockholm', state: null, country: 'SE' },
    });
    const [account] = await getDb().select().from(customers).where(sql`lower(${customers.email}) = ${email}`);

    const invoice = await createManualInvoice(
      {
        clientId: account.clientId,
        recipient: {
          email: 'ekonomi@minasidor.test',
          companyName: 'Minasidor AB',
          organizationNumber: `${org.slice(0, 6)}-${org.slice(6)}`,
          address: { line1: 'Gatan 2', line2: '', postalCode: '111 22', city: 'Stockholm' },
        },
        reference: '',
        purchaseOrder: '',
        lines: [{ variantId, quantity: 1, unitAmountMinor: null }],
        shipping: { mode: 'none' },
        daysUntilDue: 30,
        memo: '',
        note: '',
      },
      'Gabriel'
    );

    cookieJar.set(CUSTOMER_SESSION_COOKIE, (await createCustomerSessionValue(account.id)).value);
    const orders = await getCustomerOrders(20);
    cookieJar.clear();
    const shown = orders.find(order => order.number === invoice.orderId);
    expect(shown?.invoices.map(row => row.kind)).toEqual(['invoice']);
  });
});
