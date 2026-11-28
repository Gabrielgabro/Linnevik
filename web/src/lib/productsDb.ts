/**
 * Databasfrågorna för katalogen i adminvyn.
 *
 * Skilt från catalogDb.ts därför att den filen svarar på vad sajten behöver
 * veta — brödsmulor och kategoriträd — medan den här svarar på vad den som
 * sköter katalogen behöver kunna göra. Neon-drivrutinen får inte följa med ut
 * i klientpaketet, så inget här importeras av en klientkomponent.
 */

import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import { getDb } from '@/lib/db';
import {
  cartItems,
  collections,
  orderItems,
  productCollections,
  productImages,
  products,
  productVariants,
  type ProductImageRow,
  type ProductRow,
  type ProductVariantRow,
} from '@/lib/db/schema';

export function productsConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

export type ProductListRow = {
  id: number;
  handle: string;
  title: string;
  active: boolean;
  status: string;
  stripeProductId: string | null;
  tags: string[];
  supplier: string;
  variantCount: number;
  priceMinMinor: number | null;
  priceMaxMinor: number | null;
  currency: string | null;
  stock: number;
  /** Minst en variant säljs utan lagerföring. Då är produkten aldrig slut (§3.2). */
  untracked: boolean;
  primaryCollection: string | null;
  thumbnailUrl: string | null;
  thumbnailAlt: string | null;
};

/**
 * Listan, med allt som behövs för att kunna sortera och filtrera i webbläsaren.
 * Sammanräkningarna görs i databasen: katalogen är liten, men en fråga per
 * produkt vore ändå fel form på lösningen.
 */
export async function listProductsForAdmin(): Promise<ProductListRow[]> {
  if (!productsConfigured()) return [];

  // Varianterna är den enda joinen här, så aggregaten är oförvanskade. Kategori
  // och bild hämtas i egna frågor nedan — hade de joinats in i samma fråga
  // skulle raderna multipliceras och summan av lagret bli fel.
  const rows = await getDb()
    .select({
      id: products.id,
      handle: products.handle,
      title: products.title,
      active: products.active,
      status: products.status,
      stripeProductId: products.stripeProductId,
      tags: products.tags,
      supplier: products.supplier,
      variantCount: sql<number>`count(${productVariants.id})::int`,
      priceMinMinor: sql<number | null>`min(${productVariants.priceMinor})::int`,
      priceMaxMinor: sql<number | null>`max(${productVariants.priceMinor})::int`,
      currency: sql<string | null>`min(${productVariants.currency})`,
      stock: sql<number>`coalesce(sum(${productVariants.inventoryQuantity}), 0)::int`,
      // Minst en variant säljs utan lagerföring (§3.2): då finns ingen gräns,
      // och produkten är inte slut hur lagret än står.
      untracked: sql<boolean>`coalesce(bool_or(not ${productVariants.inventoryTracked}), false)`,
    })
    .from(products)
    .leftJoin(productVariants, eq(productVariants.productId, products.id))
    .groupBy(products.id)
    .orderBy(asc(products.title));

  if (!rows.length) return [];

  const ids = rows.map(row => row.id);

  const primaries = await getDb()
    .select({ productId: productCollections.productId, title: collections.titleSv })
    .from(productCollections)
    .innerJoin(collections, eq(collections.id, productCollections.collectionId))
    .where(and(eq(productCollections.isPrimary, true), inArray(productCollections.productId, ids)));
  const primaryByProduct = new Map(primaries.map(row => [row.productId, row.title]));

  const thumbs = await getDb()
    .select({
      productId: productImages.productId,
      url: productImages.url,
      altText: productImages.altText,
      position: productImages.position,
    })
    .from(productImages)
    .where(inArray(productImages.productId, ids))
    .orderBy(asc(productImages.productId), asc(productImages.position), asc(productImages.id));
  const thumbByProduct = new Map<number, { url: string; altText: string | null }>();
  for (const row of thumbs) {
    if (!thumbByProduct.has(row.productId)) {
      thumbByProduct.set(row.productId, { url: row.url, altText: row.altText });
    }
  }

  return rows.map(row => ({
    ...row,
    primaryCollection: primaryByProduct.get(row.id) ?? null,
    thumbnailUrl: thumbByProduct.get(row.id)?.url ?? null,
    thumbnailAlt: thumbByProduct.get(row.id)?.altText ?? null,
  }));
}

export type VariantPricingVariant = {
  id: number;
  sku: string;
  optionValues: Array<{ name: string; value: string }>;
  priceMinor: number;
  /** Förhandlat inköpspris i öre, handskrivet i /admin. NULL = inget angivet. */
  supplierCostMinor: number | null;
  /** Hur många vi tar hem per omgång från leverantören. NULL = inte bestämt. */
  purchaseBatchSize: number | null;
};

export type VariantPricingProduct = {
  id: number;
  handle: string;
  title: string;
  imageUrl: string | null;
  imageAlt: string | null;
  variants: VariantPricingVariant[];
};

/**
 * Produkter från en leverantör, med sina varianter och butiksbilden, för
 * prissättningsvyerna. Listan byggs av vad som faktiskt ligger i databasen och
 * inte av en hårdkodad produktlista, så en ny produkt dyker upp utan kodändring.
 *
 * `minVariants` finns för att de två vyerna vill ha olika saker: egna produkter
 * är intressanta först när de har mer än en variant (annars räcker "vårt pris"
 * i huvudgrafen), medan Franzén-vyn är den enda prisbilden som finns för de
 * produkterna och därför ska visa även envariantsprodukter.
 */
async function listVariantProductsBySupplier(
  supplier: string,
  { minVariants }: { minVariants: number }
): Promise<VariantPricingProduct[]> {
  if (!productsConfigured()) return [];

  const rows = await getDb()
    .select({
      productId: products.id,
      handle: products.handle,
      title: products.title,
      variantId: productVariants.id,
      sku: productVariants.sku,
      optionValues: productVariants.optionValues,
      priceMinor: productVariants.priceMinor,
      supplierCostMinor: productVariants.supplierCostMinor,
      purchaseBatchSize: productVariants.purchaseBatchSize,
    })
    .from(products)
    .innerJoin(productVariants, eq(productVariants.productId, products.id))
    .where(and(eq(products.supplier, supplier), eq(products.active, true)))
    .orderBy(asc(products.title), asc(productVariants.position), asc(productVariants.sku));

  const byProduct = new Map<number, VariantPricingProduct>();
  for (const row of rows) {
    let entry = byProduct.get(row.productId);
    if (!entry) {
      entry = { id: row.productId, handle: row.handle, title: row.title, imageUrl: null, imageAlt: null, variants: [] };
      byProduct.set(row.productId, entry);
    }
    entry.variants.push({
      id: row.variantId,
      sku: row.sku,
      optionValues: row.optionValues,
      priceMinor: row.priceMinor,
      supplierCostMinor: row.supplierCostMinor,
      purchaseBatchSize: row.purchaseBatchSize,
    });
  }
  const result = [...byProduct.values()].filter(p => p.variants.length >= minVariants);
  if (!result.length) return result;

  // Samma bild kunden ser på produktsidan: första bilden i positionsordning.
  const ids = result.map(p => p.id);
  const thumbs = await getDb()
    .select({
      productId: productImages.productId,
      url: productImages.url,
      altText: productImages.altText,
      position: productImages.position,
    })
    .from(productImages)
    .where(inArray(productImages.productId, ids))
    .orderBy(asc(productImages.productId), asc(productImages.position), asc(productImages.id));
  const thumbByProduct = new Map<number, { url: string; altText: string | null }>();
  for (const row of thumbs) {
    if (!thumbByProduct.has(row.productId)) {
      thumbByProduct.set(row.productId, { url: row.url, altText: row.altText });
    }
  }

  for (const p of result) {
    const thumb = thumbByProduct.get(p.id);
    p.imageUrl = thumb?.url ?? null;
    p.imageAlt = thumb?.altText ?? null;
  }
  return result;
}

/**
 * Egna produkter (leverantör Linnevik). Tvåvariantsregeln gällde när listan
 * bara var ett tillägg under produktgraferna; nu är variantvyn hela prisbilden
 * för de egna produkterna, och då måste även en envariantsprodukt med — annars
 * försvinner Täcke Daniel (enda varianten TAC-DAN-220200-3D) helt ur verktyget.
 * Samma skäl som gör att Franzén-listan tar minVariants: 1.
 */
export async function listLinnevikVariantProducts(): Promise<VariantPricingProduct[]> {
  return listVariantProductsBySupplier('Linnevik', { minVariants: 1 });
}

/**
 * Produkterna vi köper av Franzén. Här gäller inte tvåvariantsregeln: sidan
 * /admin/franzen är hela prisbilden för de här produkterna, så även en
 * envariantsprodukt (tofflorna) måste gå att prissätta där.
 *
 * Leverantörssträngen är den som `0029_franzen_supplier_backfill.sql` satte.
 */
export const FRANZEN_SUPPLIER = 'Franzén Textil i Kinna';

export async function listFranzenVariantProducts(): Promise<VariantPricingProduct[]> {
  return listVariantProductsBySupplier(FRANZEN_SUPPLIER, { minVariants: 1 });
}

export type VariantWithUsage = ProductVariantRow & {
  /** Antal orderrader. En variant som sålts ska inaktiveras, inte raderas. */
  orderLineCount: number;
};

export type ProductDetail = {
  product: ProductRow;
  variants: VariantWithUsage[];
  images: ProductImageRow[];
  collectionIds: number[];
  primaryCollectionId: number | null;
};

export async function getProductDetail(handle: string): Promise<ProductDetail | null> {
  if (!productsConfigured()) return null;
  const db = getDb();

  const [product] = await db.select().from(products).where(eq(products.handle, handle)).limit(1);
  if (!product) return null;

  const variants = await db
    .select({
      variant: productVariants,
      orderLineCount: sql<number>`count(${orderItems.id})::int`,
    })
    .from(productVariants)
    .leftJoin(orderItems, eq(orderItems.variantId, productVariants.id))
    .where(eq(productVariants.productId, product.id))
    .groupBy(productVariants.id)
    // Samma ordning som kunden ser på produktsidan. SKU:n avgör bara mellan
    // två varianter som aldrig flyttats isär.
    .orderBy(asc(productVariants.position), asc(productVariants.sku));

  const images = await db
    .select()
    .from(productImages)
    .where(eq(productImages.productId, product.id))
    .orderBy(asc(productImages.position), asc(productImages.id));

  const links = await db
    .select({ collectionId: productCollections.collectionId, isPrimary: productCollections.isPrimary })
    .from(productCollections)
    .where(eq(productCollections.productId, product.id));

  return {
    product,
    variants: variants.map(row => ({ ...row.variant, orderLineCount: row.orderLineCount })),
    images,
    collectionIds: links.map(link => link.collectionId),
    primaryCollectionId: links.find(link => link.isPrimary)?.collectionId ?? null,
  };
}

/**
 * En handle av en titel. Bara a–z, siffror och bindestreck: den hamnar i en
 * URL och ska gå att skriva av för hand. Svenska tecken translittereras hellre
 * än tas bort, så att "Täcke" blir "tacke" och inte "tcke".
 */
export function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[åä]/g, 'a')
    .replace(/ö/g, 'o')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

/** Ledig handle. Lägger på -2, -3 … tills den är obruten. */
export async function availableHandle(base: string): Promise<string> {
  const slug = slugify(base) || 'produkt';
  const taken = await getDb()
    .select({ handle: products.handle })
    .from(products)
    .where(sql`${products.handle} = ${slug} or ${products.handle} like ${slug + '-%'}`);
  if (!taken.some(row => row.handle === slug)) return slug;

  const used = new Set(taken.map(row => row.handle));
  for (let n = 2; n < 1000; n += 1) {
    if (!used.has(`${slug}-${n}`)) return `${slug}-${n}`;
  }
  throw new Error('Kunde inte hitta en ledig handle.');
}

export type ProductInput = Partial<
  Pick<
    ProductRow,
    | 'title'
    | 'titleEn'
    | 'handle'
    | 'handleEn'
    | 'descriptionHtml'
    | 'descriptionHtmlEn'
    | 'tags'
    | 'productType'
    | 'supplier'
    | 'seoTitle'
    | 'seoDescription'
    | 'seoTitleEn'
    | 'seoDescriptionEn'
    | 'leadTime'
    | 'status'
    | 'publishedAt'
  >
>;

export async function createProduct(input: ProductInput & { title: string }): Promise<ProductRow> {
  const handle = input.handle ? slugify(input.handle) : await availableHandle(input.title);
  // Utan engelsk adress ger produkten 404 på /en (§1.11). Den svenska
  // adressen duger tills någon anger en engelsk.
  const handleEn = input.handleEn ? slugify(input.handleEn) : handle;
  const status = input.status ?? 'active';
  const [row] = await getDb()
    .insert(products)
    .values({
      ...input,
      handle,
      handleEn,
      title: input.title,
      status,
      publishedAt: status === 'active' ? (input.publishedAt ?? new Date()) : null,
      source: 'linnevik',
    })
    .returning();
  return row;
}

export async function updateProduct(id: number, patch: ProductInput): Promise<ProductRow | null> {
  // Handlen hamnar i en URL. Formuläret tar emot fri text, så den tvättas här
  // och inte bara när produkten skapas — annars blir "Täcke Sebastian" en
  // adress med blanksteg och å i sig.
  const handlePatch = {
    ...(patch.handle ? { handle: slugify(patch.handle) } : {}),
    ...(patch.handleEn ? { handleEn: slugify(patch.handleEn) } : {}),
  };
  const statusPatch = patch.status
    ? {
        status: patch.status,
        ...(patch.status === 'active' ? { publishedAt: patch.publishedAt ?? new Date() } : {}),
      }
    : {};
  const [row] = await getDb()
    .update(products)
    .set({ ...patch, ...handlePatch, ...statusPatch, updatedAt: new Date() })
    .where(eq(products.id, id))
    .returning();
  return row ?? null;
}

/**
 * Vad som står i vägen för att radera en produkt, och varför.
 *
 * Sålt går före allt annat: en produkt som finns på en order raderas aldrig,
 * hur gärna man än vill. `order_items.variant_id` är `set null`, så databasen
 * hade tillåtit det och tyst klippt bandet mellan ordern och vad som såldes.
 * Arkivering är svaret där — produkten försvinner från sajten (`catalogDb`
 * läser bara `status = 'active'`) men ordern går fortfarande att läsa.
 */
export type ProductRemoval =
  | { removable: true; variantCount: number; imageCount: number }
  | { removable: false; reason: 'sold' | 'in_cart'; message: string };

export async function productRemoval(id: number): Promise<ProductRemoval> {
  const db = getDb();

  const [{ sold }] = await db
    .select({ sold: sql<number>`count(${orderItems.id})::int` })
    .from(orderItems)
    .innerJoin(productVariants, eq(productVariants.id, orderItems.variantId))
    .where(eq(productVariants.productId, id));
  if (sold > 0) {
    return {
      removable: false,
      reason: 'sold',
      message:
        'Produkten finns på en eller flera ordrar och kan inte raderas — ordern ska gå att läsa i ' +
        'efterhand. Arkivera den i stället: då försvinner den från sajten men historiken är kvar.',
    };
  }

  // §1.10: en variant i en varukorg går inte att radera, och inte heller
  // produkten den hör till. Förr tömdes kundernas korgrader i tysthet.
  const [{ inCart }] = await db
    .select({ inCart: sql<number>`count(*)::int` })
    .from(cartItems)
    .innerJoin(productVariants, eq(productVariants.id, cartItems.variantId))
    .where(eq(productVariants.productId, id));
  if (inCart > 0) {
    return {
      removable: false,
      reason: 'in_cart',
      message:
        'Produkten ligger i en kundkorg och kan inte raderas just nu. Arkivera den i stället: ' +
        'då försvinner den från sajten och kan inte köpas.',
    };
  }

  const [{ variantCount }] = await db
    .select({ variantCount: sql<number>`count(*)::int` })
    .from(productVariants)
    .where(eq(productVariants.productId, id));
  const [{ imageCount }] = await db
    .select({ imageCount: sql<number>`count(*)::int` })
    .from(productImages)
    .where(eq(productImages.productId, id));

  return { removable: true, variantCount, imageCount };
}

/**
 * Raderar produkten med sina varianter. Bilder och kategorikopplingar följer
 * med genom FK:ernas `cascade`; bildernas URL:er returneras så att anroparen
 * kan städa filerna i Blob, som databasen inte känner till.
 *
 * Kastar hellre än att låta en FK göra det — `productRemoval` säger vad som
 * står i vägen på svenska, medan felet från databasen inte säger något alls.
 *
 * En variant som ligger i någons korg är `restrict` mot cart_items, så den
 * raden måste bort innan varianten kan raderas. Att göra det tyst är ett
 * medvetet val: `productRemoval` blockerar redan på `sold`, så en korg som
 * faktiskt hunnit bli en order stoppas där — det som är kvar här är bara
 * korgar som aldrig gick till kassan. Varje berörd korgs `version` höjs så
 * att kundens klient (som pollar på version) upptäcker att raden försvann.
 */
export async function deleteProduct(id: number): Promise<{ imageUrls: string[] }> {
  const blocked = await productRemoval(id);
  if (!blocked.removable) throw new Error(blocked.message);

  const db = getDb();
  const images = await db
    .select({ url: productImages.url })
    .from(productImages)
    .where(eq(productImages.productId, id));

  await db.delete(productVariants).where(eq(productVariants.productId, id));
  await db.delete(products).where(eq(products.id, id));
  return { imageUrls: images.map(image => image.url) };
}

export type VariantInput = Partial<
  Pick<
    ProductVariantRow,
    | 'sku'
    | 'optionValues'
    | 'optionValuesEn'
    | 'priceMinor'
    | 'currency'
    | 'inventoryQuantity'
    | 'minimumOrderQuantity'
    | 'orderIncrement'
    | 'supplierCostMinor'
    | 'purchaseBatchSize'
    | 'inventoryTracked'
    | 'availableForSale'
    | 'active'
  >
>;

export async function createVariant(
  productId: number,
  input: VariantInput & { sku: string; priceMinor: number }
): Promise<ProductVariantRow> {
  // Utan den här kontrollen når ett felaktigt id främmandenyckeln, och svaret
  // blir ett 500 utan förklaring i stället för ett begripligt fel.
  const [parent] = await getDb()
    .select({ id: products.id })
    .from(products)
    .where(eq(products.id, productId))
    .limit(1);
  if (!parent) throw new Error('Produkten finns inte.');

  const [row] = await getDb()
    .insert(productVariants)
    .values({
      ...input,
      productId,
      // Ingen Stripe-nyckel: kassan skapar sina priser själv, och nyckeln var
      // unik, så en SKU som bara skilde sig i - . _ föll på den (plan.md, K5).
      stripeLookupKey: null,
    })
    .returning();
  return row;
}

export async function updateVariant(
  id: number,
  patch: VariantInput
): Promise<ProductVariantRow | null> {
  const [row] = await getDb()
    .update(productVariants)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(productVariants.id, id))
    .returning();
  return row ?? null;
}

/**
 * En variant som förekommer på en order raderas inte. `order_items.variant_id`
 * är `set null`, så databasen hade tillåtit det — och tyst klippt bandet mellan
 * ordern och vad som faktiskt såldes. Inaktivera i stället.
 */
export async function deleteVariant(id: number): Promise<void> {
  const [{ count }] = await getDb()
    .select({ count: sql<number>`count(*)::int` })
    .from(orderItems)
    .where(eq(orderItems.variantId, id));
  if (count > 0) {
    throw new Error('Varianten finns på en order och kan inte tas bort. Inaktivera den i stället.');
  }
  // cart_items är `restrict`. Utan den här kontrollen blir en variant som
  // ligger i någons korg ett 500 utan förklaring.
  const [{ inCart }] = await getDb()
    .select({ inCart: sql<number>`count(*)::int` })
    .from(cartItems)
    .where(eq(cartItems.variantId, id));
  if (inCart > 0) {
    throw new Error(
      'Varianten ligger i en aktiv kundkorg och kan inte tas bort just nu. Inaktivera den i stället.'
    );
  }
  await getDb().delete(productVariants).where(eq(productVariants.id, id));
}

/**
 * Kategorikopplingarna skrivs om i ett svep. Den primära sätts sist och i en
 * egen sats: det partiella unika indexet tillåter bara en primär per produkt,
 * och att skriva flera rader med is_primary på en gång skulle krocka med det.
 */
export async function setProductCollections(
  productId: number,
  collectionIds: number[],
  primaryId: number | null
): Promise<void> {
  const db = getDb();
  const unique = [...new Set(collectionIds)];
  const primary = primaryId !== null && unique.includes(primaryId) ? primaryId : null;

  await db.delete(productCollections).where(eq(productCollections.productId, productId));
  if (!unique.length) return;

  await db
    .insert(productCollections)
    .values(unique.map((collectionId, index) => ({ productId, collectionId, position: index })));

  if (primary !== null) {
    await db
      .update(productCollections)
      .set({ isPrimary: true })
      .where(
        and(
          eq(productCollections.productId, productId),
          eq(productCollections.collectionId, primary)
        )
      );
  }
}

/**
 * Lägger bilden sist. Platsen räknas ut i samma sats som raden skrivs, och
 * `product_images_product_position_key` (0051) släpper bara igenom en bild per
 * plats: två samtidiga uppladdningar som räknar fram samma plats krockar, och
 * den som förlorar räknar om.
 */
export async function addImage(input: {
  productId: number;
  url: string;
  blobPathname: string;
  altText?: string | null;
}): Promise<ProductImageRow> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const result = await getDb().execute(sql`
        insert into product_images (product_id, url, blob_pathname, alt_text, position)
        select ${input.productId}, ${input.url}, ${input.blobPathname}, ${input.altText ?? null}::text,
               coalesce(max(position) + 1, 0)
        from product_images where product_id = ${input.productId}
        returning id
      `);
      const row = await getImage(Number((result.rows[0] as { id: number }).id));
      if (!row) throw new Error('Bilden försvann medan den sparades.');
      return row;
    } catch (error) {
      if (attempt >= 10 || !isPositionConflict(error)) throw error;
    }
  }
}

/** Unik-krocken på (product_id, position), hur drivrutinen än har slagit in den. */
function isPositionConflict(error: unknown): boolean {
  for (let current = error as { code?: unknown; constraint?: unknown; cause?: unknown; message?: unknown } | undefined; current; current = current.cause as typeof current) {
    if (current.constraint === 'product_images_product_position_key') return true;
    if (current.code === '23505' && String(current.message ?? '').includes('product_images_product_position_key')) return true;
  }
  return false;
}

export async function getImage(id: number): Promise<ProductImageRow | null> {
  const [row] = await getDb().select().from(productImages).where(eq(productImages.id, id)).limit(1);
  return row ?? null;
}

export async function removeImage(id: number): Promise<void> {
  await getDb().delete(productImages).where(eq(productImages.id, id));
}

export async function updateImage(
  id: number,
  patch: { altText?: string | null }
): Promise<ProductImageRow | null> {
  const [row] = await getDb()
    .update(productImages)
    .set(patch)
    .where(eq(productImages.id, id))
    .returning();
  return row ?? null;
}

/**
 * Ny ordning på en produkts bilder, i den ordning id:na kommer. En enda sats:
 * antingen byter alla plats eller ingen, och två bilder hamnar aldrig på
 * samma plats (0051). Bilder som inte nämns läggs efter, i sin gamla ordning.
 */
export async function reorderImages(productId: number, orderedIds: number[]): Promise<void> {
  // Som en Postgres-array i text: drizzle vecklar annars ut listan till en
  // parentes av parametrar, som inte går att göra om till int[].
  const ids = `{${[...new Set(orderedIds)].filter(Number.isInteger).join(',')}}`;
  await getDb().execute(sql`
    update product_images pi
    set position = ranked.position
    from (
      select id, (row_number() over (
        order by array_position(${ids}::int[], id) nulls last, position, id
      ) - 1)::int as position
      from product_images where product_id = ${productId}
    ) ranked
    where ranked.id = pi.id and ranked.position <> pi.position
  `);
}

// ---------------------------------------------------------------------------
// Kategorier
// ---------------------------------------------------------------------------

export type CollectionListRow = {
  id: number;
  handle: string;
  handleEn: string | null;
  titleSv: string;
  titleEn: string;
  descriptionHtml: string | null;
  descriptionHtmlEn: string | null;
  seoTitle: string | null;
  seoTitleEn: string | null;
  seoDescription: string | null;
  seoDescriptionEn: string | null;
  imageUrl: string | null;
  imageAltText: string | null;
  parentId: number | null;
  position: number;
  active: boolean;
  productCount: number;
};

/** Leverantörer som redan finns på någon produkt, för att slippa särskrivningar och särstavningar. */
export async function listSuppliersForAdmin(): Promise<string[]> {
  if (!productsConfigured()) return [];
  const rows = await getDb()
    .selectDistinct({ supplier: products.supplier })
    .from(products)
    .orderBy(asc(products.supplier));
  return rows.map(row => row.supplier);
}

export async function listCollectionsForAdmin(): Promise<CollectionListRow[]> {
  if (!productsConfigured()) return [];
  return getDb()
    .select({
      id: collections.id,
      handle: collections.handle,
      handleEn: collections.handleEn,
      titleSv: collections.titleSv,
      titleEn: collections.titleEn,
      descriptionHtml: collections.descriptionHtml,
      descriptionHtmlEn: collections.descriptionHtmlEn,
      seoTitle: collections.seoTitle,
      seoTitleEn: collections.seoTitleEn,
      seoDescription: collections.seoDescription,
      seoDescriptionEn: collections.seoDescriptionEn,
      imageUrl: collections.imageUrl,
      imageAltText: collections.imageAltText,
      parentId: collections.parentId,
      position: collections.position,
      active: collections.active,
      productCount: sql<number>`count(${productCollections.productId})::int`,
    })
    .from(collections)
    .leftJoin(productCollections, eq(productCollections.collectionId, collections.id))
    .groupBy(collections.id)
    .orderBy(asc(collections.position), asc(collections.titleSv));
}

export type CollectionInput = {
  titleSv?: string;
  titleEn?: string;
  descriptionHtml?: string | null;
  descriptionHtmlEn?: string | null;
  seoTitle?: string | null;
  seoTitleEn?: string | null;
  seoDescription?: string | null;
  seoDescriptionEn?: string | null;
  handle?: string;
  handleEn?: string;
  parentId?: number | null;
  position?: number;
  active?: boolean;
};

export async function createCollection(
  input: CollectionInput & { titleSv: string; titleEn: string }
): Promise<{ id: number }> {
  const handle = input.handle ? slugify(input.handle) : slugify(input.titleSv);
  const handleEn = input.handleEn ? slugify(input.handleEn) : handle;
  const [row] = await getDb()
    .insert(collections)
    .values({ ...input, handle, handleEn, titleSv: input.titleSv, titleEn: input.titleEn })
    .returning({ id: collections.id });
  return row;
}

/**
 * Kastar när föräldern inte finns, eller när flytten skulle skapa en cykel.
 * Databasen hindrar bara att en kategori är sin egen förälder; en längre
 * rundgång hade i stället gjort varje brödsmula under den tyst avhuggen,
 * eftersom getProductBreadcrumb bara slutar räkna vid maxDepth.
 *
 * `id` får vara 0 för en kategori som ännu inte finns — den kan inte stänga
 * en cykel, men föräldern måste ändå existera.
 */
export async function assertNoCycle(id: number, parentId: number | null): Promise<void> {
  if (parentId === null) return;
  if (parentId === id) throw new Error('En kategori kan inte vara sin egen förälder.');

  const rows = await getDb()
    .select({ id: collections.id, parentId: collections.parentId })
    .from(collections);
  if (!rows.some(row => row.id === parentId)) {
    throw new Error('Den överordnade kategorin finns inte.');
  }
  const parentOf = new Map(rows.map(row => [row.id, row.parentId]));

  let cursor: number | null = parentId;
  const seen = new Set<number>([id]);
  while (cursor !== null) {
    if (seen.has(cursor)) throw new Error('Den flytten skulle göra kategoriträdet cirkulärt.');
    seen.add(cursor);
    cursor = parentOf.get(cursor) ?? null;
  }
}

/** Returnerar adresserna som faktiskt skrevs — anroparen behöver dem för omdirigeringen. */
export async function updateCollection(
  id: number,
  patch: CollectionInput
): Promise<{ handle: string; handleEn: string | null } | null> {
  if (patch.parentId !== undefined) await assertNoCycle(id, patch.parentId);
  // Samma som för produkter: handlen är en adress, inte en fritext.
  const handlePatch = {
    ...(patch.handle ? { handle: slugify(patch.handle) } : {}),
    ...(patch.handleEn ? { handleEn: slugify(patch.handleEn) } : {}),
  };
  const [row] = await getDb()
    .update(collections)
    .set({ ...patch, ...handlePatch, updatedAt: new Date() })
    .where(eq(collections.id, id))
    .returning({ handle: collections.handle, handleEn: collections.handleEn });
  return row ?? null;
}

/**
 * Kastar hellre än att låta FK:n göra det: `parent_id` är `restrict`, så en
 * kategori med barn går inte att ta bort, och felet därifrån är obegripligt.
 */
export async function deleteCollection(id: number): Promise<void> {
  const [{ count }] = await getDb()
    .select({ count: sql<number>`count(*)::int` })
    .from(collections)
    .where(and(eq(collections.parentId, id), ne(collections.id, id)));
  if (count > 0) {
    throw new Error('Kategorin har underkategorier. Flytta eller ta bort dem först.');
  }
  await getDb().delete(collections).where(eq(collections.id, id));
}

/**
 * Ny ordning på en produkts varianter, i den ordning id:na kommer.
 *
 * Samma form som `reorderImages`. Villkoret på `productId` är inte formalia:
 * utan det kan ett id ur en annan produkt flyttas om härifrån.
 */
export async function reorderVariants(productId: number, orderedIds: number[]): Promise<void> {
  const db = getDb();
  for (const [index, id] of orderedIds.entries()) {
    await db
      .update(productVariants)
      .set({ position: index, updatedAt: new Date() })
      .where(and(eq(productVariants.id, id), eq(productVariants.productId, productId)));
  }
}

/**
 * Kopierar en produkt med sina varianter och kategorikopplingar.
 *
 * En ny artikel i en befintlig serie skrevs förr av för hand, fält för fält
 * och variant för variant. Kopian är medvetet ofärdig på tre sätt:
 *
 * - **Utkast**, aldrig aktiv. En kopia som gick live i samma sekund som den
 *   skapades vore ett misstag som kunder kan se.
 * - **Ingen Stripe-koppling.** Id:t är deterministiskt ur handlen, och kopian
 *   har en egen handle — den ska kopplas för sig.
 * - **Inga bilder.** Raderna pekar på filer i Blob, och två produkter som
 *   delar en fil betyder att den som raderas först tar bilden med sig.
 *
 * SKU:n är unik i hela katalogen och kan inte kopieras rakt av. Suffixet är
 * med flit fult: det ska vara omöjligt att missa att det behöver bytas.
 */
export async function duplicateProduct(id: number): Promise<ProductRow> {
  const db = getDb();
  const [source] = await db.select().from(products).where(eq(products.id, id)).limit(1);
  if (!source) throw new Error('Produkten finns inte.');

  const handle = await availableHandle(`${source.handle}-kopia`);
  const [copy] = await db
    .insert(products)
    .values({
      handle,
      handleEn: handle,
      title: `${source.title} (kopia)`,
      titleEn: source.titleEn ? `${source.titleEn} (copy)` : null,
      descriptionHtml: source.descriptionHtml,
      descriptionHtmlEn: source.descriptionHtmlEn,
      tags: source.tags,
      productType: source.productType,
      vendor: source.vendor,
      supplier: source.supplier,
      seoTitle: source.seoTitle,
      seoDescription: source.seoDescription,
      seoTitleEn: source.seoTitleEn,
      seoDescriptionEn: source.seoDescriptionEn,
      leadTime: source.leadTime,
      status: 'draft',
      source: 'linnevik',
    })
    .returning();

  const variants = await db
    .select()
    .from(productVariants)
    .where(eq(productVariants.productId, id))
    .orderBy(asc(productVariants.position), asc(productVariants.sku));

  for (const variant of variants) {
    // 60 tecken är gränsen i kolumnen; basen kapas hellre än att kopian faller.
    // availableSku lägger på -2, -3 … om suffixet ändå krockar.
    const sku = await availableSku(`${variant.sku.slice(0, 52)}-KOPIA`);
    await db.insert(productVariants).values({
      productId: copy.id,
      sku,
      optionValues: variant.optionValues,
      optionValuesEn: variant.optionValuesEn,
      priceMinor: variant.priceMinor,
      currency: variant.currency,
      // Lagret följer inte med: kopian har inga fysiska enheter någonstans.
      inventoryQuantity: 0,
      minimumOrderQuantity: variant.minimumOrderQuantity,
      orderIncrement: variant.orderIncrement,
      inventoryTracked: variant.inventoryTracked,
      availableForSale: false,
      position: variant.position,
    });
  }

  const links = await db
    .select({ collectionId: productCollections.collectionId, isPrimary: productCollections.isPrimary })
    .from(productCollections)
    .where(eq(productCollections.productId, id));
  if (links.length) {
    await setProductCollections(
      copy.id,
      links.map(link => link.collectionId),
      links.find(link => link.isPrimary)?.collectionId ?? null
    );
  }

  return copy;
}

/** Ledig SKU. Lägger på -2, -3 … tills den är obruten, som handlen. */
async function availableSku(base: string): Promise<string> {
  const taken = await getDb()
    .select({ sku: productVariants.sku })
    .from(productVariants)
    .where(sql`${productVariants.sku} = ${base} or ${productVariants.sku} like ${base + '-%'}`);
  if (!taken.some(row => row.sku === base)) return base;

  const used = new Set(taken.map(row => row.sku));
  for (let n = 2; n < 1000; n += 1) {
    if (!used.has(`${base}-${n}`)) return `${base}-${n}`;
  }
  throw new Error('Kunde inte hitta en ledig SKU för kopian.');
}
