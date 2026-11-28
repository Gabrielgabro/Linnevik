/**
 * Fynden i stresstestet 2026-11-28 (audits/2026-11-28-ui-stress-test.md).
 * Varje test kör det flöde som föll, mot databasen:
 *
 * - samtidiga bilduppladdningar dubblar inte en korgrad (§4.3)
 * - korgens summa är den ordern får, med frakt och rabatt (§4.3)
 * - en rad som inte går att köpa säger det i korgen (§5.2)
 * - en retur går att registrera (§3.6, §8.10)
 * - samma manuella faktura skapas inte två gånger (§10.9)
 * - en bankbetalning registreras en gång (§9.9)
 * - en inloggningslänk loggar in en webbläsare (§12.1)
 * - fakturaorderns bekräftelse visas bara för företaget (§6.4)
 * - den engelska sidan följer den svenska: alternativ och brödsmulor (§1.7, §1.12, A3)
 */

import { createHash, randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';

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
import { clients, customers, discountCodes, invoices, orderItems, orders, productImages, productVariants } from '@/lib/db/schema';
import { CartError, createOwnedCart, getOwnedCart, setOwnedCartItem, updateOwnedCartItem } from '@/lib/cartDb';
import { quoteCart } from '@/lib/cartQuote';
import { getCatalogProduct, getProductBreadcrumb, handleInOtherLanguage } from '@/lib/catalogDb';
import { registerCustomer } from '@/lib/commerceOperations';
import { currentCustomerMaySeeOrder } from '@/lib/customerAccount';
import { createCustomerSessionValue, CUSTOMER_SESSION_COOKIE } from '@/lib/customerSession';
import { registerBankPayment } from '@/lib/invoiceOrders';
import { reserveOrderStockStrict, setVariantStock } from '@/lib/inventoryDb';
import { claimMagicLinkToken } from '@/lib/magicLink';
import { createManualInvoice, ManualInvoiceError } from '@/lib/manualInvoice';
import { createFulfillment, createPendingOrder, getOrderById, markOrderPaid, OrderReturnError, returnOrderItems } from '@/lib/ordersDb';
import {
  addImage, createCollection, createProduct, createVariant, duplicateProduct, listProductsForAdmin,
  reorderImages, setProductCollections, updateProduct, updateVariant,
} from '@/lib/productsDb';
import { parseVariantInput } from '@/lib/productsInput';

const stamp = Date.now();
let productId: number;
let variantId: number;
let clientId: number;

beforeAll(async () => {
  process.env.INVOICE_BANKGIRO = '5673-8776';
  process.env.OWNED_COMMERCE_ENABLED = 'true';
  process.env.CUSTOMER_SESSION_SECRET ??= 'test-secret-test-secret-test-secret';
  const product = await createProduct({
    title: `Stress ${stamp}`,
    titleEn: `Stress English ${stamp}`,
    handle: `stress-sv-${stamp}`,
    handleEn: `stress-en-${stamp}`,
    status: 'active',
  });
  productId = product.id;
  const variant = await createVariant(product.id, {
    sku: `STR-${stamp}`,
    priceMinor: 10_000,
    inventoryTracked: true,
    inventoryQuantity: 500,
    availableForSale: true,
    optionValues: [{ name: 'Storlek', value: 'Stor' }],
    optionValuesEn: [{ name: 'Size', value: 'Large' }],
  });
  variantId = variant.id;
  const [client] = await getDb()
    .insert(clients)
    .values({
      customerNo: `X${stamp}`,
      name: 'Stresshotellet AB',
      invoiceEmail: 'ekonomi@stresshotellet.test',
      addressLine1: 'Hamngatan 2',
      postalCode: '111 47',
      city: 'Stockholm',
    })
    .returning();
  clientId = client.id;
});

async function stock() {
  const [row] = await getDb()
    .select({ quantity: productVariants.inventoryQuantity, reserved: productVariants.inventoryReserved })
    .from(productVariants)
    .where(eq(productVariants.id, variantId));
  return row;
}

function invoiceInput(note: string, quantity = 1) {
  return {
    clientId,
    recipient: {
      email: 'ekonomi@stresshotellet.test',
      companyName: 'Stresshotellet AB',
      organizationNumber: '556123-4567',
      address: { line1: 'Hamngatan 2', line2: '', postalCode: '111 47', city: 'Stockholm' },
    },
    reference: 'Eva Ek',
    purchaseOrder: '',
    lines: [{ variantId, quantity, unitAmountMinor: null }],
    shipping: { mode: 'none' as const },
    daysUntilDue: 30,
    memo: '',
    note,
  };
}

describe('produktbilder och varukorgen', () => {
  it('ger åtta samtidiga uppladdningar åtta olika platser', async () => {
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        addImage({ productId, url: `https://example.test/${stamp}-${index}.jpg`, blobPathname: `stress/${stamp}-${index}.jpg` })
      )
    );
    const rows = await getDb().select().from(productImages).where(eq(productImages.productId, productId));
    expect(rows.map(row => row.position).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('byter plats på bilderna i en sats', async () => {
    const before = await getDb().select().from(productImages).where(eq(productImages.productId, productId));
    const order = before.sort((a, b) => b.position - a.position).map(row => row.id);
    await reorderImages(productId, order);
    const after = await getDb().select().from(productImages).where(eq(productImages.productId, productId));
    expect(after.sort((a, b) => a.position - b.position).map(row => row.id)).toEqual(order);
  });

  it('visar en vara en gång i korgen, hur många bilder produkten än har', async () => {
    const cart = await createOwnedCart();
    await setOwnedCartItem(cart.id, variantId, 1);
    const read = (await getOwnedCart(cart.id))!;
    expect(read.lines).toHaveLength(1);
    expect(read.subtotalMinor).toBe(10_000);
    expect(read.lines[0].imageUrl).toContain(String(stamp));
  });

  it('bär namn, variant och adress på båda språken', async () => {
    const cart = await createOwnedCart();
    await setOwnedCartItem(cart.id, variantId, 1);
    const [line] = (await getOwnedCart(cart.id))!.lines;
    expect(line).toMatchObject({
      productTitle: `Stress ${stamp}`,
      productTitleEn: `Stress English ${stamp}`,
      productHandle: `stress-sv-${stamp}`,
      productHandleEn: `stress-en-${stamp}`,
      variantTitle: [{ name: 'Storlek', value: 'Stor' }],
      variantTitleEn: [{ name: 'Size', value: 'Large' }],
    });
  });

  it('leder det andra språkets adress till rätt sida', async () => {
    expect(await handleInOtherLanguage('product', `stress-sv-${stamp}`, 'en')).toBe(`stress-en-${stamp}`);
    expect(await handleInOtherLanguage('product', `stress-en-${stamp}`, 'sv')).toBe(`stress-sv-${stamp}`);
    expect(await handleInOtherLanguage('product', `finns-inte-${stamp}`, 'en')).toBeNull();
  });
});

describe('den engelska sidan (A3)', () => {
  it('får sina alternativ från variantformuläret, och en kopia får dem med sig', async () => {
    const product = await createProduct({ title: `Stress alternativ ${stamp}`, handleEn: `stress-options-${stamp}`, status: 'active' });
    const variant = await createVariant(product.id, {
      sku: `STRO-${stamp}`, priceMinor: 5_000, inventoryTracked: false, availableForSale: true,
      optionValues: [{ name: 'Storlek', value: 'Liten' }],
    });
    // Utan översättning visar den engelska sidan den svenska texten.
    expect((await getCatalogProduct(`stress-options-${stamp}`, 'en'))!.options).toEqual([{ name: 'Storlek', values: ['Liten'] }]);

    await updateVariant(
      variant.id,
      parseVariantInput(
        { optionValues: [{ name: 'Storlek', value: 'Liten' }], optionValuesEn: [{ name: 'Size', value: 'Small' }] },
        { partial: true }
      )
    );
    expect((await getCatalogProduct(`stress-options-${stamp}`, 'en'))!.options).toEqual([{ name: 'Size', values: ['Small'] }]);
    expect((await getCatalogProduct(product.handle, 'sv'))!.options).toEqual([{ name: 'Storlek', values: ['Liten'] }]);

    const copy = await duplicateProduct(product.id);
    const copied = await getDb().select().from(productVariants).where(eq(productVariants.productId, copy.id));
    expect(copied[0].optionValuesEn).toEqual([{ name: 'Size', value: 'Small' }]);
  });

  it('länkar brödsmulan till kategorins engelska adress', async () => {
    const collection = await createCollection({
      titleSv: `Stresskategori ${stamp}`, titleEn: `Stress category ${stamp}`,
      handle: `stresskategori-${stamp}`, handleEn: `stress-category-${stamp}`,
    });
    await setProductCollections(productId, [collection.id], collection.id);
    expect(await getProductBreadcrumb(`stress-en-${stamp}`, 'en')).toEqual([
      { handle: `stress-category-${stamp}`, title: `Stress category ${stamp}` },
    ]);
    expect(await getProductBreadcrumb(`stress-sv-${stamp}`, 'sv')).toEqual([
      { handle: `stresskategori-${stamp}`, title: `Stresskategori ${stamp}` },
    ]);
    expect(await handleInOtherLanguage('collection', `stresskategori-${stamp}`, 'en')).toBe(`stress-category-${stamp}`);
  });
});

describe('korgens summa', () => {
  it('är den summa ordern får, med frakten', async () => {
    const cart = await createOwnedCart();
    await setOwnedCartItem(cart.id, variantId, 2);
    const quote = await quoteCart((await getOwnedCart(cart.id))!);
    expect(quote.shippingMinor).not.toBeNull();

    const orderId = await createPendingOrder(
      quote.lines.map(line => ({
        variantId: line.variantId, sku: line.sku, title: line.productTitle, quantity: line.quantity,
        unitAmountMinor: line.unitAmountMinor, currency: line.currency, stripeProductId: null,
      })),
      'sv',
      undefined,
      { shipping: { id: null, name: 'Frakt', amountMinor: quote.shippingMinor! } }
    );
    const order = (await getOrderById(orderId))!;
    expect(quote.totalIncVatMinor).toBe(order.totalMinor);
    expect(quote.vatMinor).toBe(order.taxMinor);
  });

  it('räknar in en giltig rabattkod och förklarar en ogiltig', async () => {
    const code = `STRESS${stamp}`;
    await getDb().insert(discountCodes).values({ code, title: 'Stress', kind: 'percentage', value: 10, currency: 'sek', active: true });
    const cart = await createOwnedCart();
    await setOwnedCartItem(cart.id, variantId, 2);
    const read = (await getOwnedCart(cart.id))!;

    const plain = await quoteCart(read);
    const discounted = await quoteCart(read, { discountCode: code.toLowerCase() });
    expect(discounted.discount).toMatchObject({ code, amountMinor: 2_000 });
    expect(discounted.totalIncVatMinor).toBeLessThan(plain.totalIncVatMinor);

    const unknown = await quoteCart(read, { discountCode: 'FINNSINTE' });
    expect(unknown.discount).toBeNull();
    expect(unknown.discountError).toBe('INVALID');
    expect(unknown.totalIncVatMinor).toBe(plain.totalIncVatMinor);
  });

  it('nekar ett antal som bygger på en inaktuell flik', async () => {
    const cart = await createOwnedCart();
    const added = (await setOwnedCartItem(cart.id, variantId, 1))!;
    const lineId = added.lines[0].id;
    // Flik A och flik B visar båda 1 och trycker på plus.
    await updateOwnedCartItem(cart.id, lineId, 2, 1);
    await expect(updateOwnedCartItem(cart.id, lineId, 2, 1)).rejects.toMatchObject({ status: 409 });
    await expect(updateOwnedCartItem(cart.id, lineId, 2, 1)).rejects.toBeInstanceOf(CartError);
    expect((await getOwnedCart(cart.id))!.lines[0].quantity).toBe(2);
  });
});

describe('en rad som inte går att köpa', () => {
  it('säger det i korgen när lagret har sjunkit och när produkten är arkiverad', async () => {
    const product = await createProduct({ title: `Stress arkiv ${stamp}`, status: 'active' });
    const variant = await createVariant(product.id, {
      sku: `STRA-${stamp}`, priceMinor: 5_000, inventoryTracked: true, inventoryQuantity: 10,
      availableForSale: true, optionValues: [{ name: 'Storlek', value: 'En' }],
    });
    const cart = await createOwnedCart();
    await setOwnedCartItem(cart.id, variant.id, 5);
    expect((await getOwnedCart(cart.id))!.lines[0].problem).toBeNull();

    await setVariantStock(variant.id, 3, 'test', 'sålt');
    expect((await getOwnedCart(cart.id))!.lines[0]).toMatchObject({ problem: 'INSUFFICIENT_STOCK', availableQuantity: 3 });

    await updateProduct(product.id, { status: 'archived' });
    const [line] = (await getOwnedCart(cart.id))!.lines;
    expect(line.problem).toBe('NOT_FOR_SALE');
  });

  it('räknar inte en produkt utan lagerföring som slut i admin', async () => {
    const product = await createProduct({ title: `Stress utan lager ${stamp}`, status: 'active' });
    await createVariant(product.id, {
      sku: `STRU-${stamp}`, priceMinor: 5_000, inventoryTracked: false, inventoryQuantity: 0,
      availableForSale: true, optionValues: [{ name: 'Storlek', value: 'En' }],
    });
    const rows = await listProductsForAdmin();
    expect(rows.find(row => row.id === product.id)).toMatchObject({ stock: 0, untracked: true });
    expect(rows.find(row => row.id === productId)).toMatchObject({ untracked: false });
  });
});

describe('retur', () => {
  it('registreras, och lägger tillbaka varorna om admin inte väljer bort det', async () => {
    const orderId = await createPendingOrder(
      [{ variantId, sku: `STR-${stamp}`, title: 'Stress', quantity: 3, unitAmountMinor: 10_000, currency: 'sek', stripeProductId: null }],
      'sv',
      undefined,
      { vat: { mode: 'explicit', bps: 2500, rateId: null } }
    );
    expect(await reserveOrderStockStrict(orderId, 'checkout', new Date(Date.now() + 3_600_000))).toBe(true);
    const order = (await getOrderById(orderId))!;
    await markOrderPaid({
      sessionId: order.stripeSessionId, paymentIntentId: `pi_${order.stripeSessionId}`, email: null, customerName: 'Test',
      shippingAddress: null, subtotalMinor: order.subtotalMinor, taxMinor: order.taxMinor, totalMinor: order.totalMinor, currency: 'sek',
    });
    const [item] = await getDb().select().from(orderItems).where(eq(orderItems.orderId, orderId));
    await createFulfillment({ orderId, status: 'shipped', items: [{ orderItemId: item.id, quantity: 3 }], actor: 'Gabriel' });
    const shipped = await stock();

    await returnOrderItems({ orderId, items: [{ orderItemId: item.id, quantity: 1 }], restock: true, actor: 'Gabriel', note: 'Fel storlek' });
    expect((await stock()).quantity).toBe(shipped.quantity + 1);

    await returnOrderItems({ orderId, items: [{ orderItemId: item.id, quantity: 1 }], restock: false, actor: 'Gabriel' });
    expect((await stock()).quantity).toBe(shipped.quantity + 1);

    const returned = await getDb().execute(sql`
      select quantity, restock, note from order_item_returns where order_id = ${orderId} order by id
    `);
    expect(returned.rows).toEqual([
      { quantity: 1, restock: true, note: 'Fel storlek' },
      { quantity: 1, restock: false, note: null },
    ]);

    // Tre skickade, två returnerade: en till går, två går inte (§8.10).
    await expect(
      returnOrderItems({ orderId, items: [{ orderItemId: item.id, quantity: 2 }], restock: true, actor: 'Gabriel' })
    ).rejects.toBeInstanceOf(OrderReturnError);
  });
});

describe('manuell faktura', () => {
  it('skapas en gång när samma inskickning kommer två gånger samtidigt', async () => {
    const input = invoiceInput(`dubbel-${stamp}`);
    const results = await Promise.allSettled([createManualInvoice(input, 'Gabriel'), createManualInvoice(input, 'Johan')]);
    const created = results.filter(result => result.status === 'fulfilled');
    const refused = results.filter(result => result.status === 'rejected') as PromiseRejectedResult[];
    expect(created).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0].reason).toBeInstanceOf(ManualInvoiceError);
    expect(refused[0].reason.status).toBe(409);

    // Ett tredje försök strax efteråt pekar på ordern som redan finns.
    const orderId = (created[0] as PromiseFulfilledResult<{ orderId: number }>).value.orderId;
    await expect(createManualInvoice(input, 'Gabriel')).rejects.toThrow(`#${orderId}`);

    const issued = await getDb()
      .select({ id: invoices.id })
      .from(invoices)
      .innerJoin(orders, eq(orders.id, invoices.orderId))
      .where(eq(orders.clientId, clientId));
    expect(issued).toHaveLength(1);
  });

  it('låser inte nästa försök när inskickningen föll på ett fel admin kan rätta', async () => {
    const input = invoiceInput(`lager-${stamp}`, 100_000);
    await expect(createManualInvoice(input, 'Gabriel')).rejects.toThrow('Lagret räcker inte');
    // Samma inskickning igen möts av samma lagerfel, inte av "skapades nyss".
    await expect(createManualInvoice(input, 'Gabriel')).rejects.toThrow('Lagret räcker inte');
  });
});

describe('bankbetalning', () => {
  it('registreras en gång av åtta samtidiga klick', async () => {
    const { orderId, totalMinor } = await createManualInvoice(invoiceInput(`bank-${stamp}`), 'Gabriel');
    const today = new Date().toISOString().slice(0, 10);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => registerBankPayment({ orderId, amountMinor: totalMinor, paidOn: today, note: null, actor: 'Gabriel' }))
    );
    expect(results.filter(result => result.ok)).toHaveLength(1);
    expect(results.filter(result => !result.ok).every(result => !result.ok && result.status === 409)).toBe(true);
    expect((await getOrderById(orderId))!.paymentStatus).toBe('paid');
  });
});

describe('inloggningslänk och bekräftelsesida', () => {
  let accountId: number;
  let accountClientId: number;

  beforeAll(async () => {
    const email = `stress-${stamp}@stressgasten.test`;
    const body = `558${String(stamp).slice(-6)}`;
    let sum = 0;
    for (let i = 0; i < body.length; i += 1) {
      let digit = Number(body[i]) * (i % 2 === 0 ? 2 : 1);
      if (digit > 9) digit -= 9;
      sum += digit;
    }
    await registerCustomer({
      email,
      firstName: 'Stina',
      lastName: 'Gäst',
      taxId: `${body}${(10 - (sum % 10)) % 10}`,
      companyName: 'Stressgästen AB',
      address: { line1: 'Gatan 2', line2: null, postal_code: '111 22', city: 'Stockholm', state: null, country: 'SE' },
    });
    const [account] = await getDb().select().from(customers).where(sql`lower(${customers.email}) = ${email}`);
    accountId = account.id;
    accountClientId = account.clientId;
  });

  async function loginToken(): Promise<string> {
    const raw = randomBytes(32).toString('base64url');
    await getDb().execute(sql`
      insert into customer_login_tokens (customer_id, token_hash, email, expires_at)
      values (${accountId}, ${createHash('sha256').update(raw).digest('hex')}, 'x@x.test', now() + interval '15 minutes')
    `);
    return raw;
  }

  it('godtar samma webbläsare en gång till, men ingen annan', async () => {
    const token = await loginToken();
    const browser = 'a'.repeat(32);
    expect(await claimMagicLinkToken(token, browser)).toEqual({ status: 'ok', customerId: accountId });
    // Ett dubbelt anrop från samma klick.
    expect(await claimMagicLinkToken(token, browser)).toEqual({ status: 'ok', customerId: accountId });
    // En annan webbläsare med samma länk, med eget slumptal eller utan.
    expect(await claimMagicLinkToken(token, 'b'.repeat(32))).toEqual({ status: 'expired' });
    expect(await claimMagicLinkToken(token)).toEqual({ status: 'expired' });
  });

  it('har inget fönster alls för en länk som löstes in utan slumptal', async () => {
    const token = await loginToken();
    expect((await claimMagicLinkToken(token)).status).toBe('ok');
    expect((await claimMagicLinkToken(token)).status).toBe('expired');
  });

  it('visar fakturaorderns bekräftelse bara för företagets webbkonton', async () => {
    const own = { customerId: null, clientId: accountClientId };
    const other = { customerId: null, clientId };

    cookieJar.clear();
    expect(await currentCustomerMaySeeOrder(own)).toBe(false);

    cookieJar.set(CUSTOMER_SESSION_COOKIE, (await createCustomerSessionValue(accountId)).value);
    expect(await currentCustomerMaySeeOrder(own)).toBe(true);
    expect(await currentCustomerMaySeeOrder(other)).toBe(false);
    expect(await currentCustomerMaySeeOrder({ customerId: accountId, clientId: null })).toBe(true);
    cookieJar.clear();
  });
});
