import { and, asc, eq, sql } from 'drizzle-orm';
import { getDb } from '@/lib/db';
import { cartItems, carts, products, productVariants } from '@/lib/db/schema';
import { assertCartProductChannel, assertOrderable, isMadeToOrder, lineProblem, type CartRuleError } from '@/lib/cartRules';
import { FALLBACK_PRICING_VERSION, OWNED_CART_TTL_DAYS } from '@/lib/commerceConfig';
import { getPricingConfig } from '@/lib/pricing';
import { currentPricingVersion } from '@/lib/pricingConfigDb';
import { priceOrder } from '@/lib/pricingRules';
import { landedCostMinorForSku } from '@/lib/landedCostLookup';
import { vatOn, vatPercent } from '@/lib/vat';
import { reopenCartFromCheckout } from '@/lib/checkoutAttempts';

export class CartError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 404 | 409 = 400
  ) {
    super(message);
    this.name = 'CartError';
  }
}

type CartLineRow = {
  id: number;
  variantId: number;
  quantity: number;
  sku: string;
  productHandle: string;
  productTitle: string;
  variantTitle: Array<{ name: string; value: string }>;
  /** De engelska motsvarigheterna. Saknas en översättning står den svenska här (§5.6). */
  productHandleEn: string;
  productTitleEn: string;
  variantTitleEn: Array<{ name: string; value: string }>;
  /** Varför raden inte går att köpa just nu, eller `null` (§5.2). */
  problem: CartRuleError['code'] | null;
  unitAmountMinor: number;
  currency: string;
  imageUrl: string | null;
  imageAlt: string | null;
  stripeProductId: string | null;
  // Beställningsreglerna följer med varje rad så att korgen kan stega antalet
  // på samma sätt som `assertOrderable` kräver. Utan dem stegar korgens +/−
  // med 1 och servern nekar varje ändring på en vara med annat minsta antal.
  minimumOrderQuantity: number;
  orderIncrement: number;
  /** `null` när lagret inte följs — då finns inget tak. */
  availableQuantity: number | null;
};

export type OwnedCart = {
  id: string;
  status: string;
  customerNo: string | null;
  locale: string;
  currency: string;
  pricingVersion: string;
  version: number;
  expiresAt: Date;
  lines: Array<CartLineRow & { lineAmountMinor: number }>;
  /** Exklusive moms, som priserna visas på sajten. */
  subtotalMinor: number;
  /** Exklusive moms. Rabatter och frakt läggs på i kassan. */
  totalMinor: number;
  /** Momsen på summan, redovisad separat så kassan inte är första stället den syns. */
  vatMinor: number;
  totalIncVatMinor: number;
  vatPercent: number;
};

function expiresAt(): Date {
  return new Date(Date.now() + OWNED_CART_TTL_DAYS * 24 * 60 * 60 * 1000);
}

export async function createOwnedCart(input: {
  locale?: string;
  currency?: string;
  customerNo?: string | null;
} = {}): Promise<OwnedCart> {
  const id = crypto.randomUUID();
  await getDb().insert(carts).values({
    id,
    locale: input.locale === 'en' ? 'en' : 'sv',
    currency: (input.currency || 'sek').toLowerCase(),
    customerNo: input.customerNo || null,
    // Vilken version av mängdrabatten korgen föddes under. Korgen prissätts
    // om vid varje läsning, så stämpeln säger vad som gällde när den skapades
    // — ordern bär i sin tur den version som gällde när den frystes.
    pricingVersion: await currentPricingVersion().catch(() => FALLBACK_PRICING_VERSION),
    expiresAt: expiresAt(),
  });
  return (await getOwnedCart(id))!;
}

export async function getOwnedCart(id: string): Promise<OwnedCart | null> {
  const [cart] = await getDb().select().from(carts).where(eq(carts.id, id)).limit(1);
  if (!cart) return null;

  let status = cart.status;
  if (status === 'active' && cart.expiresAt.getTime() <= Date.now()) {
    status = 'expired';
    await getDb()
      .update(carts)
      .set({ status, updatedAt: new Date() })
      .where(and(eq(carts.id, id), eq(carts.status, 'active')));
  }

  const rows = await getDb()
    .select({
      id: cartItems.id,
      variantId: productVariants.id,
      quantity: cartItems.quantity,
      sku: productVariants.sku,
      productHandle: products.handle,
      productTitle: products.title,
      variantTitle: productVariants.optionValues,
      productHandleEn: products.handleEn,
      productTitleEn: products.titleEn,
      variantTitleEn: productVariants.optionValuesEn,
      listPriceMinor: productVariants.priceMinor,
      currency: productVariants.currency,
      // Produktens första bild, som en delfråga och inte en join: en join mot
      // bilderna ger en korgrad per träff, och två bilder på samma plats
      // dubblade då raden och beloppet i kassan (stresstest 2026-11-28).
      imageUrl: sql<string | null>`(
        select pi.url from product_images pi where pi.product_id = ${products.id}
        order by pi.position, pi.id limit 1)`,
      imageAlt: sql<string | null>`(
        select pi.alt_text from product_images pi where pi.product_id = ${products.id}
        order by pi.position, pi.id limit 1)`,
      stripeProductId: products.stripeProductId,
      tags: products.tags,
      productActive: products.active,
      variantActive: productVariants.active,
      availableForSale: productVariants.availableForSale,
      minimumOrderQuantity: productVariants.minimumOrderQuantity,
      orderIncrement: productVariants.orderIncrement,
      inventoryTracked: productVariants.inventoryTracked,
      availableQuantity: sql<number>`${productVariants.inventoryQuantity} - ${productVariants.inventoryReserved}`,
    })
    .from(cartItems)
    .innerJoin(productVariants, eq(productVariants.id, cartItems.variantId))
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(eq(cartItems.cartId, id))
    .orderBy(asc(cartItems.createdAt));

  const pricingConfigForCart = await getPricingConfig();
  // Samma anrop som kassan gör, med samma kontext. Korgens summa och det
  // Stripe debiterar får aldrig kunna skilja sig åt. Hela korgen prissätts i
  // ett svep, eftersom `orderValue` mäter trappan på ordervärdet och därför
  // inte går att räkna rad för rad.
  const priced = priceOrder(
    pricingConfigForCart,
    rows.map(row => ({
      sku: row.sku,
      listPriceMinor: row.listPriceMinor,
      quantity: row.quantity,
      isMto: isMadeToOrder(row.tags),
      landedCostMinor: landedCostMinorForSku(row.sku),
    }))
  );
  const lines = rows.map((row, index) => {
    const unitAmountMinor = priced.lines[index].unitAmountMinor;
    const available = Number(row.availableQuantity);
    const variantTitle = row.variantTitle ?? [];
    const variantTitleEn = row.variantTitleEn ?? [];
    return {
      id: row.id,
      variantId: row.variantId,
      quantity: row.quantity,
      sku: row.sku,
      productHandle: row.productHandle,
      productTitle: row.productTitle,
      variantTitle,
      productHandleEn: row.productHandleEn || row.productHandle,
      productTitleEn: row.productTitleEn || row.productTitle,
      // Samma regel som produktsidan (catalogDb): en engelsk uppsättning med
      // fel antal alternativ är inaktuell, och då visas den svenska.
      variantTitleEn: variantTitleEn.length === variantTitle.length ? variantTitleEn : variantTitle,
      problem: lineProblem(
        {
          sku: row.sku,
          tags: row.tags,
          active: row.productActive && row.variantActive,
          availableForSale: row.availableForSale,
          inventoryTracked: row.inventoryTracked,
          inventoryQuantity: available,
          minimumOrderQuantity: row.minimumOrderQuantity,
          orderIncrement: row.orderIncrement,
        },
        row.quantity
      ),
      unitAmountMinor,
      currency: row.currency,
      imageUrl: row.imageUrl,
      imageAlt: row.imageAlt,
      stripeProductId: row.stripeProductId,
      minimumOrderQuantity: row.minimumOrderQuantity,
      orderIncrement: row.orderIncrement,
      availableQuantity: row.inventoryTracked ? available : null,
      lineAmountMinor: unitAmountMinor * row.quantity,
    };
  });
  const currencies = new Set(lines.map(line => line.currency));
  if (currencies.size > 1 || (currencies.size === 1 && !currencies.has(cart.currency))) {
    throw new CartError('Korgen innehåller produkter i olika valutor.', 409);
  }
  const subtotalMinor = lines.reduce((sum, line) => sum + line.lineAmountMinor, 0);
  // Korgen räknas exklusive moms, precis som priserna visas. Momsen redovisas
  // separat så att kassan inte är första stället kunden ser den.
  const vatMinor = vatOn(subtotalMinor);

  return {
    ...cart,
    status,
    lines,
    subtotalMinor,
    totalMinor: subtotalMinor,
    vatMinor,
    totalIncVatMinor: subtotalMinor + vatMinor,
    vatPercent: vatPercent(),
  };
}

async function requireEditableCart(id: string) {
  let cart = await getOwnedCart(id);
  if (!cart) throw new CartError('Korgen finns inte.', 404);
  // Kunden kom tillbaka från Stripe och ändrar korgen: betalsidan stängs och
  // korgen öppnas igen (§5.5, checkoutAttempts.ts).
  if (cart.status === 'checkout_started' && (await reopenCartFromCheckout(id, cart.version))) {
    cart = await getOwnedCart(id);
    if (!cart) throw new CartError('Korgen finns inte.', 404);
  }
  if (cart.status !== 'active') throw new CartError('Korgen kan inte längre ändras.', 409);
  return cart;
}

async function requireVariant(variantId: number, quantity: number) {
  const [variant] = await getDb()
    .select({
      id: productVariants.id,
      sku: productVariants.sku,
      active: productVariants.active,
      availableForSale: productVariants.availableForSale,
      inventoryTracked: productVariants.inventoryTracked,
      inventoryQuantity: sql<number>`${productVariants.inventoryQuantity} - ${productVariants.inventoryReserved}`,
      minimumOrderQuantity: productVariants.minimumOrderQuantity,
      orderIncrement: productVariants.orderIncrement,
      tags: products.tags,
    })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(and(eq(productVariants.id, variantId), eq(products.active, true)))
    .limit(1);
  if (!variant) throw new CartError('Varianten finns inte.', 404);
  // SAMPLE_ONLY och MTO är offert-/provprodukter, aldrig korgprodukter.
  // Spärren är server-side så ett direkt API-anrop inte kan gå runt UI:t.
  assertCartProductChannel(variant.tags, variant.sku);
  assertOrderable(variant, quantity);
  return variant;
}

/**
 * `add` lägger antalet till det som redan ligger i korgen — det är vad
 * "Lägg i varukorg" betyder när kunden återvänder till en produktsida.
 * `set` skriver över, för de anrop som redan vet det slutliga antalet.
 * Summan valideras mot beställningsreglerna innan den skrivs, så en påfyllnad
 * aldrig kan lämna raden på ett antal servern inte hade accepterat direkt.
 */
export async function setOwnedCartItem(
  cartId: string,
  variantId: number,
  quantity: number,
  mode: 'add' | 'set' = 'set'
) {
  const cart = await requireEditableCart(cartId);
  const existing = cart.lines.find(line => line.variantId === variantId);
  const targetQuantity = mode === 'add' ? (existing?.quantity ?? 0) + quantity : quantity;
  await requireVariant(variantId, targetQuantity);
  const result = await getDb().execute(sql`
    with eligible as (
      select id from carts
      where id = ${cartId} and status = 'active' and version = ${cart.version}
        and expires_at > now()
      for update
    ), upserted as (
      insert into cart_items (cart_id, variant_id, quantity)
      select id, ${variantId}, ${targetQuantity} from eligible
      on conflict (cart_id, variant_id) do update
        set quantity = ${targetQuantity}, updated_at = now()
      returning id
    ), bumped as (
      update carts set version = version + 1, updated_at = now(), expires_at = ${expiresAt()}
      where id in (select id from eligible) and exists (select 1 from upserted)
      returning id
    )
    select id from bumped
  `);
  if (!result.rows.length) throw new CartError('Korgen ändrades samtidigt. Försök igen.', 409);
  return getOwnedCart(cartId);
}

/**
 * `expectedQuantity` är antalet fliken visade när kunden tryckte. Två flikar
 * som båda visar 1 och trycker på plus skickar båda "2": utan kontrollen
 * svarar servern ja två gånger och det ena trycket försvinner. Nu får den
 * andra fliken 409 och läser om korgen.
 */
export async function updateOwnedCartItem(
  cartId: string,
  itemId: number,
  quantity: number,
  expectedQuantity?: number
) {
  const cart = await requireEditableCart(cartId);
  // Raden läses ur samma korgläsning som versionen, så att antalet och
  // versionen som låser skrivningen nedan hör ihop.
  const item = cart.lines.find(line => line.id === itemId);
  if (!item) throw new CartError('Korgartikeln finns inte.', 404);
  if (expectedQuantity !== undefined && item.quantity !== expectedQuantity) {
    throw new CartError('Antalet ändrades i en annan flik. Korgen har lästs om.', 409);
  }
  await requireVariant(item.variantId, quantity);
  const result = await getDb().execute(sql`
    with eligible as (
      select id from carts
      where id = ${cartId} and status = 'active' and version = ${cart.version}
        and expires_at > now()
      for update
    ), changed as (
      update cart_items set quantity = ${quantity}, updated_at = now()
      where id = ${itemId} and cart_id in (select id from eligible)
      returning id
    ), bumped as (
      update carts set version = version + 1, updated_at = now(), expires_at = ${expiresAt()}
      where id in (select id from eligible) and exists (select 1 from changed)
      returning id
    )
    select id from bumped
  `);
  if (!result.rows.length) throw new CartError('Korgen ändrades samtidigt. Försök igen.', 409);
  return getOwnedCart(cartId);
}

export async function removeOwnedCartItem(cartId: string, itemId: number) {
  const cart = await requireEditableCart(cartId);
  const result = await getDb().execute(sql`
    with eligible as (
      select id from carts
      where id = ${cartId} and status = 'active' and version = ${cart.version}
        and expires_at > now()
      for update
    ), removed as (
      delete from cart_items
      where id = ${itemId} and cart_id in (select id from eligible)
      returning id
    ), bumped as (
      update carts set version = version + 1, updated_at = now(), expires_at = ${expiresAt()}
      where id in (select id from eligible) and exists (select 1 from removed)
      returning id
    )
    select id from bumped
  `);
  if (!result.rows.length) throw new CartError('Korgartikeln saknas eller korgen ändrades.', 409);
  return getOwnedCart(cartId);
}

export async function validateOwnedCartForCheckout(id: string): Promise<OwnedCart> {
  const cart = await requireEditableCart(id);
  if (!cart.lines.length) throw new CartError('Korgen är tom.', 400);
  for (const line of cart.lines) await requireVariant(line.variantId, line.quantity);
  return cart;
}

export async function markOwnedCartCheckoutStarted(id: string, version: number): Promise<void> {
  await getDb()
    .update(carts)
    .set({ status: 'checkout_started', checkoutStartedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(carts.id, id), eq(carts.version, version), eq(carts.status, 'active')));
}
