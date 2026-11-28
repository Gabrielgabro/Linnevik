/**
 * Korgens summa, räknad som kassan räknar den (§4.3).
 *
 * Korgen visade förr varorna plus moms och ingenting annat. Frakten och
 * rabattkoden kom först i kassan, så "Totalt inkl. moms" var lägre än det
 * kunden sedan betalade (stresstest 2026-11-28). Här går korgen genom samma
 * `resolveDiscount`, `resolveShipping` och `orderTotals` som ordern.
 *
 * En kod som inte går att använda stoppar inte korgen: summan räknas utan
 * den, och skälet följer med som en kod som korgsidan översätter.
 */

import type { OwnedCart } from '@/lib/cartDb';
import { DiscountError, resolveDiscount, resolveShipping } from '@/lib/commerceOperations';
import { orderTotals } from '@/lib/vat';

export type CartQuote = {
  discount: { code: string; amountMinor: number; freeShipping: boolean } | null;
  /** Varför den angivna koden inte gäller, som `DISCOUNT_<skäl>` i översättningarna. */
  discountError: string | null;
  /** `null` när ingen fraktregel passar. Då går det inte att betala i kassan (§4.12). */
  shippingMinor: number | null;
  vatMinor: number;
  totalIncVatMinor: number;
};

export async function quoteCart(
  cart: OwnedCart,
  input: { discountCode?: string | null; email?: string | null } = {}
): Promise<OwnedCart & CartQuote> {
  if (!cart.lines.length) {
    return { ...cart, discount: null, discountError: null, shippingMinor: 0, vatMinor: 0, totalIncVatMinor: 0 };
  }

  let discount: CartQuote['discount'] = null;
  let discountError: string | null = null;
  try {
    const applied = await resolveDiscount({
      code: input.discountCode,
      subtotalMinor: cart.subtotalMinor,
      currency: cart.currency,
      email: input.email,
    });
    if (applied) discount = { code: applied.code, amountMinor: applied.amountMinor, freeShipping: applied.freeShipping };
  } catch (error) {
    if (!(error instanceof DiscountError)) throw error;
    discountError = error.reason;
  }

  const shipping = await resolveShipping({
    subtotalMinor: cart.subtotalMinor,
    discountMinor: discount?.amountMinor,
    currency: cart.currency,
    countryCode: 'SE',
    freeShipping: discount?.freeShipping,
  });
  const totals = orderTotals({
    subtotalMinor: cart.subtotalMinor,
    discountMinor: discount?.amountMinor,
    shippingMinor: shipping?.amountMinor,
  });
  return {
    ...cart,
    discount,
    discountError,
    shippingMinor: shipping ? shipping.amountMinor : null,
    vatMinor: totals.taxMinor,
    totalIncVatMinor: totals.totalMinor,
  };
}
