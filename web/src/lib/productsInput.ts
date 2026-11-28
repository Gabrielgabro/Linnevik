/**
 * Inläsning och kontroll av det som skickas in från katalogformulären.
 *
 * Samma hållning som clientsInput.ts: tomma strängar blir null, och allt som
 * går vidare in i databasen kontrolleras här och inte bara i formuläret.
 * Skälet är skarpare här än för kundregistret — `price_minor` är beloppet som
 * pricing.ts skickar till Stripe, så ett fel tal här blir ett fel pris i kassan.
 */

import { InputError } from '@/lib/clientsInput';
import type { CollectionInput, ProductInput, VariantInput } from '@/lib/productsDb';

export { InputError };

type Body = Record<string, unknown>;

function text(body: Body, key: string, max = 200): string | null {
  const value = body[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new InputError(`${key} måste vara text.`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > max) throw new InputError(`${key} får vara högst ${max} tecken.`);
  return trimmed;
}

function bool(body: Body, key: string): boolean | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new InputError(`${key} måste vara ja eller nej.`);
}

/** Heltal ≥ 0. Öre får inte vara flyttal och inte negativa — CHECK:en i
 *  databasen säger samma sak, men felet därifrån går inte att visa för någon. */
function count(body: Body, key: string, max = 100_000_000): number | undefined {
  const value = body[key];
  if (value === undefined || value === null || value === '') return undefined;
  const num = typeof value === 'number' ? value : Number(String(value).replace(',', '.'));
  if (!Number.isInteger(num) || num < 0) {
    throw new InputError(`${key} måste vara ett heltal som inte är negativt.`);
  }
  if (num > max) throw new InputError(`${key} är orimligt stort.`);
  return num;
}

/**
 * Heltal ≥ 0 som också går att tomrensa. count() svarar `undefined` både på
 * "aldrig skickat" och på "tomt fält", vilket duger för de fält som har ett
 * NOT NULL-värde att falla tillbaka på — men inte för de nullbara: ett tomt
 * inköpsprisfält betyder "ta bort priset", och den skillnaden går förlorad där.
 */
function nullableCount(body: Body, key: string, max = 100_000_000): number | null | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (value === null || (typeof value === 'string' && value.trim() === '')) return null;
  const num = typeof value === 'number' ? value : Number(String(value).replace(',', '.'));
  if (!Number.isInteger(num) || num < 0) {
    throw new InputError(`${key} måste vara ett heltal som inte är negativt.`);
  }
  if (num > max) throw new InputError(`${key} är orimligt stort.`);
  return num;
}

function intOrNull(body: Body, key: string): number | null | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const num = Number(value);
  if (!Number.isInteger(num) || num <= 0) throw new InputError(`${key} är inget giltigt id.`);
  return num;
}

/** Taggar tas emot som lista eller kommaseparerad sträng. Dubbletter faller bort. */
function tags(body: Body, key: string): string[] | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  const list = Array.isArray(value) ? value : String(value).split(',');
  const cleaned = list
    .map(item => String(item).trim())
    .filter(Boolean)
    .slice(0, 50);
  if (cleaned.some(item => item.length > 60)) throw new InputError('En tagg är för lång.');
  return [...new Set(cleaned)];
}

/**
 * De fria textfälten på en produkt, med sin längdgräns. Beskrivningarna är
 * HTML från Shopify och får vara långa. De renderas med
 * dangerouslySetInnerHTML på produktsidan, så de kommer bara härifrån —
 * fälten ligger bakom adminspärren och skrivs av oss, inte av kunder.
 */
const PRODUCT_TEXT_FIELDS = {
  titleEn: 200,
  descriptionHtml: 20_000,
  descriptionHtmlEn: 20_000,
  productType: 120,
  seoTitle: 200,
  seoDescription: 400,
  seoTitleEn: 200,
  seoDescriptionEn: 400,
  // Låg förr i Shopify-metafältet b2b.lead_time. Fritext, samma som förut:
  // "4-6 veckor", inte ett antal dagar.
  leadTime: 120,
} as const;

export function parseProductInput(body: Body, { partial = false } = {}): ProductInput {
  const title = text(body, 'title', 200);
  if (!partial && !title) throw new InputError('Produkten behöver en titel.');

  const input: ProductInput = {};
  if (title) input.title = title;

  // Ett fält som inte skickades med får inte röras. text() svarar null både för
  // "tomrensat" och för "aldrig skickat", så nyckeln måste kollas för sig —
  // annars nollar varje delvist formulär allt det inte råkade skicka med.
  // Kategoripanelen skickar bara sina kategori-id:n, och tömde på så vis
  // engelsk titel, båda beskrivningarna och varumärket på produkten den
  // sparade. Samma vakt som i parseCollectionInput och parseVariantInput.
  for (const key of Object.keys(PRODUCT_TEXT_FIELDS) as (keyof typeof PRODUCT_TEXT_FIELDS)[]) {
    if (body[key] !== undefined) input[key] = text(body, key, PRODUCT_TEXT_FIELDS[key]);
  }

  // Handlen är NOT NULL. En tomrensad handle betyder "behåll den du har", inte
  // "ta bort den" — den kan inte vara null och ska aldrig gissas här.
  const handle = text(body, 'handle', 80);
  if (handle) input.handle = handle;
  // Den engelska adressen (/en/products/…). Samma regel: tom betyder behåll.
  const handleEn = text(body, 'handleEn', 80);
  if (handleEn) input.handleEn = handleEn;

  // Leverantören är NOT NULL i databasen. Ett tomrensat fält betyder därför
  // "vi vet inte" och blir 'unknown', inte null.
  if (body.supplier !== undefined) input.supplier = text(body, 'supplier', 120) ?? 'unknown';

  const tagList = tags(body, 'tags');
  if (tagList !== undefined) input.tags = tagList;
  // `active` finns kvar i anropet för äldre formulär, men produkten har bara
  // en inställning: status (§1.9). Utan uttrycklig status blir sant aktiv och
  // falskt utkast.
  const active = bool(body, 'active');
  if (active !== undefined && body.status === undefined) input.status = active ? 'active' : 'draft';
  if (body.status !== undefined) {
    const status = text(body, 'status', 20);
    if (!status || !['active', 'draft', 'archived'].includes(status)) {
      throw new InputError('Produktstatus måste vara active, draft eller archived.');
    }
    input.status = status;
  }

  return input;
}

export function parseVariantInput(body: Body, { partial = false } = {}): VariantInput {
  const sku = text(body, 'sku', 60);
  if (!partial && !sku) throw new InputError('Varianten behöver en SKU.');

  const priceMinor = count(body, 'priceMinor');
  if (!partial && priceMinor === undefined) throw new InputError('Varianten behöver ett pris.');

  const currency = text(body, 'currency', 3);
  if (currency !== null && !/^[a-z]{3}$/.test(currency.toLowerCase())) {
    throw new InputError('Valutan måste vara tre bokstäver, till exempel sek.');
  }

  const input: VariantInput = {};
  if (sku) input.sku = sku.toUpperCase();
  if (priceMinor !== undefined) input.priceMinor = priceMinor;
  if (currency) input.currency = currency.toLowerCase();

  const inventoryQuantity = count(body, 'inventoryQuantity', 1_000_000);
  if (inventoryQuantity !== undefined) input.inventoryQuantity = inventoryQuantity;

  const minimumOrderQuantity = count(body, 'minimumOrderQuantity', 10_000);
  if (minimumOrderQuantity !== undefined) {
    if (minimumOrderQuantity < 1) throw new InputError('Minsta beställningsantal måste vara minst 1.');
    input.minimumOrderQuantity = minimumOrderQuantity;
  }

  const orderIncrement = count(body, 'orderIncrement', 10_000);
  if (orderIncrement !== undefined) {
    if (orderIncrement < 1) throw new InputError('Beställningssteget måste vara minst 1.');
    input.orderIncrement = orderIncrement;
  }

  // Inköpssidan. Båda är nullbara: tomt fält betyder "inget angivet" och inte
  // noll — utan det går ett förhandlat pris inte att ta bort igen, och en
  // beställningspost om 0 hade varit meningslös.
  const supplierCostMinor = nullableCount(body, 'supplierCostMinor', 100_000_000);
  if (supplierCostMinor !== undefined) input.supplierCostMinor = supplierCostMinor;

  const purchaseBatchSize = nullableCount(body, 'purchaseBatchSize', 1_000_000);
  if (purchaseBatchSize !== undefined) {
    if (purchaseBatchSize === 0) throw new InputError('Beställningsposten måste vara minst 1.');
    input.purchaseBatchSize = purchaseBatchSize;
  }

  const availableForSale = bool(body, 'availableForSale');
  if (availableForSale !== undefined) input.availableForSale = availableForSale;
  const inventoryTracked = bool(body, 'inventoryTracked');
  if (inventoryTracked !== undefined) input.inventoryTracked = inventoryTracked;
  const active = bool(body, 'active');
  if (active !== undefined) input.active = active;

  const optionPairs = (key: 'optionValues' | 'optionValuesEn') => {
    const options = body[key];
    if (options === undefined) return undefined;
    if (!Array.isArray(options)) throw new InputError('Varianternas alternativ måste vara en lista.');
    return options.slice(0, 10).map(item => {
      const pair = item as { name?: unknown; value?: unknown };
      const name = String(pair?.name ?? '').trim();
      const value = String(pair?.value ?? '').trim();
      if (!name || !value) throw new InputError('Ett alternativ saknar namn eller värde.');
      return { name: name.slice(0, 60), value: value.slice(0, 60) };
    });
  };
  const optionValues = optionPairs('optionValues');
  if (optionValues !== undefined) input.optionValues = optionValues;
  // Den engelska översättningen har samma struktur som den svenska (§1.7):
  // lika många alternativ, eller inga alls. Den skickas i samma anrop, så att
  // de två inte kan glida isär.
  const optionValuesEn = optionPairs('optionValuesEn');
  if (optionValuesEn !== undefined) {
    if (optionValuesEn.length && optionValuesEn.length !== (optionValues?.length ?? -1)) {
      throw new InputError('Den engelska översättningen ska ha lika många alternativ som den svenska.');
    }
    input.optionValuesEn = optionValuesEn;
  }

  return input;
}

export function parseCollectionInput(body: Body, { partial = false } = {}): CollectionInput {
  const titleSv = text(body, 'titleSv', 120);
  const titleEn = text(body, 'titleEn', 120);
  if (!partial && (!titleSv || !titleEn)) {
    throw new InputError('Kategorin behöver en titel på både svenska och engelska.');
  }

  const input: CollectionInput = {};
  if (titleSv) input.titleSv = titleSv;
  if (titleEn) input.titleEn = titleEn;

  for (const key of [
    'descriptionHtml',
    'descriptionHtmlEn',
    'seoTitle',
    'seoTitleEn',
    'seoDescription',
    'seoDescriptionEn',
  ] as const) {
    if (body[key] !== undefined) input[key] = text(body, key, 20_000) ?? null;
  }

  const handle = text(body, 'handle', 80);
  if (handle) input.handle = handle;
  const handleEn = text(body, 'handleEn', 80);
  if (handleEn) input.handleEn = handleEn;

  const parentId = intOrNull(body, 'parentId');
  if (parentId !== undefined) input.parentId = parentId;

  const position = count(body, 'position', 10_000);
  if (position !== undefined) input.position = position;

  const active = bool(body, 'active');
  if (active !== undefined) input.active = active;

  return input;
}

/**
 * Den primära kategorin, kontrollerad mot de valda.
 *
 * Kastar hellre än att tyst släppa den. Brödsmulan på produktsidan finns bara
 * om `is_primary` är satt, så en primär som försvinner på vägen in ger en
 * produkt som ser kopplad ut i admin men saknar kategori på sajten — vilket
 * inte syns förrän någon tittar på sidan.
 */
export function parsePrimaryCollectionId(body: Body, collectionIds: number[]): number | null {
  const value = body.primaryCollectionId;
  if (value === undefined || value === null) {
    if (collectionIds.length > 0) {
      throw new InputError('Välj en primär kategori — det är den brödsmulan på sajten går efter.');
    }
    return null;
  }

  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw new InputError('primaryCollectionId är inget giltigt id.');
  }
  if (!collectionIds.includes(id)) {
    throw new InputError('Den primära kategorin måste vara en av de valda kategorierna.');
  }
  return id;
}

/** Lista av id:n, för kategorikopplingar och bildordning. */
export function parseIdList(body: Body, key: string): number[] {
  const value = body[key];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new InputError(`${key} måste vara en lista.`);
  return value.map(item => {
    const id = Number(item);
    if (!Number.isInteger(id) || id <= 0) throw new InputError(`${key} innehåller ett ogiltigt id.`);
    return id;
  });
}
