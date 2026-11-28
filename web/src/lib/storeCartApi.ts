import { NextResponse, type NextRequest } from 'next/server';
import { CartError, type OwnedCart } from '@/lib/cartDb';
import { quoteCart } from '@/lib/cartQuote';
import { getCurrentCustomerFromCookies } from '@/lib/customerAccount';
import { CartRuleError } from '@/lib/cartRules';
import { ownedCommerceEnabled } from '@/lib/commerceConfig';

export function requireOwnedCommerce(): NextResponse | null {
  if (ownedCommerceEnabled()) return null;
  return NextResponse.json({ error: 'Owned commerce is not enabled.' }, { status: 503 });
}

export function cartApiError(error: unknown): NextResponse {
  if (error instanceof CartError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  if (error instanceof CartRuleError) {
    return NextResponse.json({ error: error.message, code: error.code }, { status: 400 });
  }
  console.error('[Owned cart]', error);
  return NextResponse.json({ error: 'Korgen kunde inte uppdateras.' }, { status: 500 });
}

export function positiveInteger(value: unknown, field: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new CartError(`${field} är ogiltigt.`);
  return parsed;
}

export function cartId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/i.test(value)) {
    throw new CartError('Korg-id är ogiltigt.');
  }
  return value;
}

/**
 * Korgen som svar, med frakt, rabatt och den summa kassan kommer att ta
 * (`quoteCart`). Rabattkoden skickas med som `?discountCode=` på varje anrop.
 * Kontot läses bara när en kod finns: det är bara en kod med gräns per kund
 * som behöver veta vem köparen är (§4.10).
 */
export async function cartJson(request: NextRequest, cart: OwnedCart | null, status = 200): Promise<NextResponse> {
  if (!cart) return NextResponse.json({ error: 'Korgen finns inte.' }, { status: 404 });
  const discountCode = request.nextUrl.searchParams.get('discountCode')?.slice(0, 80) || null;
  const email = discountCode ? ((await getCurrentCustomerFromCookies())?.email ?? null) : null;
  return NextResponse.json({ cart: await quoteCart(cart, { discountCode, email }) }, { status });
}
