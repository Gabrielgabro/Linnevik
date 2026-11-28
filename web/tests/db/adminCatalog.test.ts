/**
 * Katalogen i admin: startlagret syns i lagerhistoriken (K12), och ett
 * kategoribyte säger i loggen vad som ändrades (K15).
 */

import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';

vi.mock('@/lib/adminRoute', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/adminRoute')>()),
  requireAdmin: vi.fn(async () => ({ user: 'Gabriel' })),
}));

import { getDb } from '@/lib/db';
import { inventoryMovements } from '@/lib/db/schema';
import { list } from '@/lib/adminActivity';
import { createCollection, createProduct } from '@/lib/productsDb';
import { POST as postVariant } from '../../app/api/admin/products/[id]/variants/route';
import { PATCH as patchProduct } from '../../app/api/admin/products/[id]/route';

function json(url: string, method: string, body: object) {
  return new NextRequest(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

describe('katalogen i admin', () => {
  it('skriver startlagret som en lagerrörelse', async () => {
    const product = await createProduct({ title: `Lager ${Date.now()}`, status: 'draft' });
    const response = await postVariant(
      json(`http://localhost/api/admin/products/${product.id}/variants`, 'POST', {
        sku: `START-${Date.now()}`,
        priceMinor: 10_000,
        inventoryQuantity: 12,
        inventoryTracked: true,
        optionValues: [{ name: 'Storlek', value: 'En' }],
      }),
      { params: Promise.resolve({ id: String(product.id) }) }
    );
    expect(response.status).toBe(201);
    const { variant } = await response.json();
    expect(variant.inventoryQuantity).toBe(12);
    const movements = await getDb().select().from(inventoryMovements).where(eq(inventoryMovements.variantId, variant.id));
    expect(movements.map(row => [row.type, row.quantity])).toEqual([['adjust', 12]]);
  });

  it('loggar vilka kategorier produkten fick', async () => {
    const product = await createProduct({ title: `Kategori ${Date.now()}`, status: 'draft' });
    const stamp = Date.now();
    const collection = await createCollection({ titleSv: `Kat ${stamp}`, titleEn: `Cat ${stamp}` });
    const response = await patchProduct(
      json(`http://localhost/api/admin/products/${product.id}`, 'PATCH', {
        collectionIds: [collection.id],
        primaryCollectionId: collection.id,
      }),
      { params: Promise.resolve({ id: String(product.id) }) }
    );
    expect(response.status).toBe(200);
    const entry = (await list(500)).find(row => row.action === 'product.updated' && row.detail.produkt === product.title);
    expect(String(entry?.detail['ändrat'] ?? '')).toContain(`kategorier: ${collection.id}`);
  });
});
