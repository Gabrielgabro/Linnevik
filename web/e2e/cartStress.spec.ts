import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test';
import { e2eSql } from './db';

type Cart = {
  id: string;
  lines: { id: number; variantId: number; quantity: number }[];
};

async function readCart(response: APIResponse, status: number): Promise<Cart> {
  expect(response.status(), await response.text()).toBe(status);
  return (await response.json()).cart;
}

async function untrackedVariant(): Promise<number> {
  const sql = e2eSql();
  const [variant] = await sql`
    select v.id
    from product_variants v join products p on p.id = v.product_id
    where p.status = 'active' and v.active and v.available_for_sale
      and not v.inventory_tracked and v.minimum_order_quantity = 1 and v.order_increment = 1
      and v.currency = 'sek' and not (p.tags && array['MTO', 'SAMPLE_ONLY'])
    order by v.id limit 1
  `;
  if (!variant) throw new Error('Testkatalogen behöver en säljbar variant utan lagerföring och med beställningssteg 1.');
  return Number(variant.id);
}

async function openCart(request: APIRequestContext) {
  return readCart(await request.post('/api/store/cart', { data: { locale: 'sv' } }), 201);
}

test('24 samtidiga varukorgar håller sina rader åtskilda vid ändring och borttagning', async ({ request }) => {
  const variantId = await untrackedVariant();
  const ids = await Promise.all(Array.from({ length: 24 }, async () => {
    const { id } = await openCart(request);
    const cartPath = `/api/store/cart/${id}`;
    const added = await readCart(await request.post(`${cartPath}/items`, {
      data: { variantId, quantity: 2 },
    }), 201);
    expect(added.lines).toHaveLength(1);
    expect(added.lines[0]).toMatchObject({ id: expect.any(Number), variantId, quantity: 2 });
    const linePath = `${cartPath}/items/${added.lines[0].id}`;
    const updated = await readCart(await request.patch(linePath, { data: { quantity: 3 } }), 200);
    expect(updated.lines).toHaveLength(1);
    expect(updated.lines[0]).toMatchObject({ variantId, quantity: 3 });
    const reloaded = await readCart(await request.get(cartPath), 200);
    expect(reloaded.id).toBe(id);
    expect(reloaded.lines).toEqual(updated.lines);
    const emptied = await readCart(await request.delete(linePath), 200);
    expect(emptied.lines).toEqual([]);
    return id;
  }));

  expect(new Set(ids).size).toBe(24);
  const sql = e2eSql();
  const [persisted] = await sql`
    select count(*)::int as carts, count(ci.id)::int as items
    from carts c left join cart_items ci on ci.cart_id = c.id
    where c.id = any(${ids}::text[])
  `;
  expect(persisted).toEqual({ carts: 24, items: 0 });
});

test('samtidiga tillägg i en varukorg sparar alla godkända antal', async ({ request }) => {
  const variantId = await untrackedVariant();
  const { id } = await openCart(request);
  const cartPath = `/api/store/cart/${id}`;
  const addOne = () => request.post(`${cartPath}/items`, { data: { variantId, quantity: 1 } });
  const first = await readCart(await addOne(), 201);
  const results = await Promise.all(Array.from({ length: 12 }, addOne));
  const statuses = results.map(response => response.status());
  expect(statuses.every(status => status === 201 || status === 409), JSON.stringify(statuses)).toBe(true);

  const accepted = statuses.filter(status => status === 201).length;
  expect(accepted).toBeGreaterThan(0);
  const sql = e2eSql();
  const stored = await sql`select variant_id, quantity from cart_items where cart_id = ${id}`;
  expect(stored).toEqual([{ variant_id: variantId, quantity: 1 + accepted }]);
  const emptied = await readCart(await request.delete(`${cartPath}/items/${first.lines[0].id}`), 200);
  expect(emptied.lines).toEqual([]);
});
