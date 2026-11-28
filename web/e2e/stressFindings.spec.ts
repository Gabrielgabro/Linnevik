import { expect, test, type Page } from '@playwright/test';
import { loginAdmin } from './admin';
import { e2eSql } from './db';

/**
 * Fynden i stresstestet 2026-11-28 (audits/2026-11-28-ui-stress-test.md), så
 * som en besökare möter dem: korgens summa, läsfel, språk, antal, arkiverade
 * varor, Econa-ramen och butikens cache. Testet lägger upp sina egna
 * produkter i testgrenen.
 */

const stamp = Date.now();
const sv = `e2e-sv-${stamp}`;
const en = `e2e-en-${stamp}`;
const draft = `e2e-draft-${stamp}`;
const code = `E2ESTRESS${stamp}`;
let productId: number;
let draftId: number;
let small: number;
let large: number;

test.beforeAll(async () => {
  const sql = e2eSql();
  const [product] = await sql`
    insert into products (handle, handle_en, title, title_en, status, published_at, source)
    values (${sv}, ${en}, ${`E2E Svensk ${stamp}`}, ${`E2E English ${stamp}`}, 'active', now(), 'linnevik')
    returning id`;
  productId = Number(product.id);
  const variants = await sql`
    insert into product_variants (product_id, sku, option_values, option_values_en, price_minor, inventory_tracked, inventory_quantity, available_for_sale, position)
    values
      (${productId}, ${`E2E-A1-${stamp}`}, ${JSON.stringify([{ name: 'Storlek', value: 'Liten' }])}::jsonb, ${JSON.stringify([{ name: 'Size', value: 'Small' }])}::jsonb, 20000, true, 5, true, 0),
      (${productId}, ${`E2E-A2-${stamp}`}, ${JSON.stringify([{ name: 'Storlek', value: 'Stor' }])}::jsonb, ${JSON.stringify([{ name: 'Size', value: 'Large' }])}::jsonb, 20000, false, 0, true, 1)
    returning id`;
  small = Number(variants[0].id);
  large = Number(variants[1].id);
  await sql`
    insert into product_images (product_id, url, blob_pathname, position) values
      (${productId}, ${`https://e2e.public.blob.vercel-storage.com/${stamp}-a.jpg`}, ${`e2e/${stamp}-a.jpg`}, 0),
      (${productId}, ${`https://e2e.public.blob.vercel-storage.com/${stamp}-b.jpg`}, ${`e2e/${stamp}-b.jpg`}, 1)`;
  const [draftRow] = await sql`
    insert into products (handle, handle_en, title, title_en, status, source)
    values (${draft}, ${draft}, ${`E2E Utkast ${stamp}`}, ${`E2E Draft ${stamp}`}, 'draft', 'linnevik')
    returning id`;
  draftId = Number(draftRow.id);
  await sql`
    insert into product_variants (product_id, sku, option_values, price_minor, inventory_tracked, available_for_sale)
    values (${draftId}, ${`E2E-D-${stamp}`}, ${JSON.stringify([{ name: 'Storlek', value: 'En' }])}::jsonb, 10000, false, true)`;
  await sql`
    insert into discount_codes (code, title, kind, value, currency, active)
    values (${code}, 'E2E', 'percentage', 10, 'sek', true)`;
});

async function cartWith(page: Page, variantId: number, quantity: number, locale = 'sv') {
  const created = await page.request.post('/api/store/cart', { data: { locale } });
  const { cart } = await created.json();
  const added = await page.request.post(`/api/store/cart/${cart.id}/items`, { data: { variantId, quantity } });
  expect(added.status(), await added.text()).toBe(201);
  await page.goto(`/${locale}`);
  await page.evaluate(id => localStorage.setItem('linnevik_cart_id', id), cart.id);
  return { id: cart.id as string, cart: (await added.json()).cart };
}

test('korgen visar frakt, rabatt och den summa ordern får, en rad per vara', async ({ page }) => {
  const { id, cart } = await cartWith(page, large, 1);
  expect(cart.lines).toHaveLength(1);
  expect(cart.shippingMinor).not.toBeNull();
  expect(cart.totalIncVatMinor).toBe(Math.round((cart.subtotalMinor + cart.shippingMinor) * 1.25));

  await page.goto('/sv/cart');
  await expect(page.getByText('Frakt', { exact: true })).toBeVisible();
  const total = (cart.totalIncVatMinor / 100).toFixed(2);
  await expect(page.getByText(`${total} SEK`)).toBeVisible();

  await page.getByLabel('Rabattkod').fill(code);
  await page.getByRole('button', { name: 'Använd' }).click();
  await expect(page.getByText(`Rabatt (${code})`)).toBeVisible();
  const discounted = await (await page.request.get(`/api/store/cart/${id}?discountCode=${code}`)).json();
  expect(discounted.cart.discount.amountMinor).toBe(2000);
  await expect(page.getByText(`${(discounted.cart.totalIncVatMinor / 100).toFixed(2)} SEK`)).toBeVisible();

  await page.getByLabel('Rabattkod').fill('FINNSINTE');
  await page.getByRole('button', { name: 'Använd' }).click();
  await expect(page.getByText('Rabattkoden är inte giltig.')).toBeVisible();
  await expect(page.getByText(`${total} SEK`)).toBeVisible();
});

test('ett läsfel är inte en tom korg', async ({ page }) => {
  await cartWith(page, large, 1);
  await page.route('**/api/store/cart/*', route => route.abort());
  await page.goto('/sv/cart');
  await expect(page.getByText('Varukorgen kunde inte läsas')).toBeVisible();
  await expect(page.getByText('Din varukorg är tom')).toHaveCount(0);
  await page.unroute('**/api/store/cart/*');
  await page.getByRole('button', { name: 'Försök igen' }).click();
  await expect(page.getByText(`E2E Svensk ${stamp}`)).toBeVisible();
});

test('engelska korgen har engelskt namn och engelsk adress, och språkbytet hittar sidan', async ({ page }) => {
  await cartWith(page, small, 1, 'en');
  await page.goto('/en/cart');
  const link = page.getByRole('link', { name: `E2E English ${stamp}` }).last();
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute('href', `/en/products/${en}`);
  await expect(page.getByText('Small')).toBeVisible();

  // Svenska adressen under /en leder till den engelska.
  await page.goto(`/en/products/${sv}`);
  await expect(page).toHaveURL(new RegExp(`/en/products/${en}$`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(`E2E English ${stamp}`);
});

test('språkväljaren öppnas med tangentbordet', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(`/sv/products/${sv}`);
  const button = page.getByRole('button', { name: 'Change language' }).first();
  await button.focus();
  await page.keyboard.press('Enter');
  const english = page.getByRole('link', { name: /English/ }).first();
  await expect(english).toBeVisible();
  await english.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/en/products/${en}$`));
});

test('artikelnumret följer vald variant och antalet stannar vid lagret', async ({ page }) => {
  await page.goto(`/sv/products/${sv}`);
  await expect(page.getByText(`SKU: E2E-A1-${stamp}`)).toBeVisible();
  await page.getByRole('button', { name: 'Stor', exact: true }).click();
  await expect(page.getByText(`SKU: E2E-A2-${stamp}`)).toBeVisible();
  await page.getByRole('button', { name: 'Liten', exact: true }).click();
  const quantity = page.locator('input[type="number"]');
  await quantity.fill('301');
  await expect(page.getByText('Högst 5 st kan beställas')).toBeVisible();
  await quantity.blur();
  await expect(quantity).toHaveValue('5');
});

test('en arkiverad vara förklaras i korgen och stoppar kassan', async ({ page }) => {
  const sql = e2eSql();
  const handle = `e2e-arkiv-${stamp}`;
  const [product] = await sql`
    insert into products (handle, handle_en, title, status, published_at, source)
    values (${handle}, ${handle}, ${`E2E Arkiv ${stamp}`}, 'active', now(), 'linnevik') returning id`;
  const [variant] = await sql`
    insert into product_variants (product_id, sku, option_values, price_minor, inventory_tracked, available_for_sale)
    values (${product.id}, ${`E2E-K-${stamp}`}, ${JSON.stringify([{ name: 'Storlek', value: 'En' }])}::jsonb, 10000, false, true) returning id`;
  await cartWith(page, Number(variant.id), 1);
  await sql`update products set status = 'archived' where id = ${product.id}`;
  await page.goto('/sv/cart');
  await expect(page.getByText('Varan går inte längre att köpa. Ta bort den för att gå vidare.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Gå till kassan' })).toBeDisabled();
  await expect(page.getByText('Rätta de markerade raderna för att gå till kassan.')).toBeVisible();
});

test('Econa-pdf:en får visas i sidans ram', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  const blocked: string[] = [];
  page.on('console', message => {
    if (/frame|Content Security Policy|X-Frame-Options/i.test(message.text())) blocked.push(message.text());
  });
  const pdf = page.waitForResponse(response => response.url().includes('/api/pdf/econa'));
  await page.goto('/en/Econa');
  const response = await pdf;
  expect(response.status()).toBe(200);
  expect(response.headers()['x-frame-options']).toBe('SAMEORIGIN');
  expect(response.headers()['content-security-policy']).toContain("frame-ancestors 'self'");
  const main = await page.request.get('/en/Econa');
  expect(main.headers()['content-security-policy']).toContain("frame-src 'self'");
  await page.waitForTimeout(1500);
  expect(blocked, blocked.join('\n')).toEqual([]);
});

test('publicering och arkivering syns på nästa sidvisning (§1.13)', async ({ page }) => {
  // Två besök, så att svaret säkert ligger i cachen före bytet.
  expect((await page.request.get(`/sv/products/${draft}`)).status()).toBe(404);
  expect((await page.request.get(`/sv/products/${draft}`)).status()).toBe(404);
  await loginAdmin(page);
  for (let round = 0; round < 3; round += 1) {
    const publish = await page.request.patch(`/api/admin/products/${draftId}`, { data: { status: 'active' } });
    expect(publish.status(), await publish.text()).toBe(200);
    expect((await page.request.get(`/sv/products/${draft}`)).status()).toBe(200);
    expect((await page.request.get(`/sv/products/${draft}`)).status()).toBe(200);

    const archive = await page.request.patch(`/api/admin/products/${draftId}`, { data: { status: 'archived' } });
    expect(archive.status()).toBe(200);
    expect((await page.request.get(`/sv/products/${draft}`)).status()).toBe(404);
    expect((await page.request.get(`/sv/products/${draft}`)).status()).toBe(404);
  }
});
