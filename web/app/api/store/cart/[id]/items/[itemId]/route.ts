import { NextRequest } from 'next/server';
import { removeOwnedCartItem, updateOwnedCartItem } from '@/lib/cartDb';
import {
  cartApiError,
  cartId,
  cartJson,
  positiveInteger,
  requireOwnedCommerce,
} from '@/lib/storeCartApi';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string; itemId: string }> };

export async function PATCH(request: NextRequest, context: Context) {
  const unavailable = requireOwnedCommerce();
  if (unavailable) return unavailable;
  try {
    const params = await context.params;
    const id = cartId(params.id);
    const itemId = positiveInteger(params.itemId, 'itemId');
    const body = (await request.json()) as Record<string, unknown>;
    const quantity = positiveInteger(body.quantity, 'quantity');
    const expectedQuantity =
      body.expectedQuantity === undefined ? undefined : positiveInteger(body.expectedQuantity, 'expectedQuantity');
    const cart = await updateOwnedCartItem(id, itemId, quantity, expectedQuantity);
    return cartJson(request, cart);
  } catch (error) {
    return cartApiError(error);
  }
}

export async function DELETE(request: NextRequest, context: Context) {
  const unavailable = requireOwnedCommerce();
  if (unavailable) return unavailable;
  try {
    const params = await context.params;
    const id = cartId(params.id);
    const itemId = positiveInteger(params.itemId, 'itemId');
    const cart = await removeOwnedCartItem(id, itemId);
    return cartJson(request, cart);
  } catch (error) {
    return cartApiError(error);
  }
}
