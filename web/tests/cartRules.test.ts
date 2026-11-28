import { describe, expect, it } from 'vitest';
import {
  assertCartProductChannel,
  assertOrderable,
  CartRuleError,
  isMadeToOrder,
  lineProblem,
  type Orderability,
} from '@/lib/cartRules';

const variant: Orderability = {
  sku: 'TEST-1',
  active: true,
  availableForSale: true,
  inventoryTracked: true,
  inventoryQuantity: 100,
  minimumOrderQuantity: 10,
  orderIncrement: 5,
};

function codeFor(quantity: number, patch: Partial<Orderability> = {}) {
  try {
    assertOrderable({ ...variant, ...patch }, quantity);
  } catch (error) {
    return (error as CartRuleError).code;
  }
  return null;
}

describe('owned cart orderability', () => {
  it('accepts the MOQ and valid pack increments', () => {
    expect(codeFor(10)).toBeNull();
    expect(codeFor(25)).toBeNull();
  });

  it('rejects invalid, below-MOQ, and off-increment quantities', () => {
    expect(codeFor(0)).toBe('INVALID_QUANTITY');
    expect(codeFor(5)).toBe('BELOW_MINIMUM');
    expect(codeFor(12)).toBe('INVALID_INCREMENT');
  });

  it('rejects inactive and unavailable variants', () => {
    expect(codeFor(10, { active: false })).toBe('NOT_FOR_SALE');
    expect(codeFor(10, { availableForSale: false })).toBe('NOT_FOR_SALE');
  });

  it('enforces stock only when inventory is tracked', () => {
    expect(codeFor(105)).toBe('INSUFFICIENT_STOCK');
    expect(codeFor(105, { inventoryTracked: false })).toBeNull();
  });

  it('keeps MTO and sample-only products out of the cart channel', () => {
    expect(() => assertCartProductChannel(['MTO'], 'MTO-1')).toThrowError(CartRuleError);
    expect(() => assertCartProductChannel(['SAMPLE_ONLY'], 'SAMPLE-1')).toThrowError(CartRuleError);
    expect(() => assertCartProductChannel([], 'STOCK-1')).not.toThrow();
  });
});

describe('a line already in the cart (§5.2)', () => {
  const line = { ...variant, tags: [] as string[] };

  it('has no problem while it can still be bought', () => {
    expect(lineProblem(line, 10)).toBeNull();
  });

  it('names why it cannot be bought any more', () => {
    expect(lineProblem({ ...line, active: false }, 10)).toBe('NOT_FOR_SALE');
    expect(lineProblem({ ...line, inventoryQuantity: 5 }, 10)).toBe('INSUFFICIENT_STOCK');
    expect(lineProblem({ ...line, minimumOrderQuantity: 20 }, 10)).toBe('BELOW_MINIMUM');
    expect(lineProblem({ ...line, tags: ['SAMPLE_ONLY'] }, 10)).toBe('NOT_FOR_SALE');
  });
});

describe('made-to-order products (§2.1)', () => {
  it('treats MTO and SAMPLE_ONLY as the same thing', () => {
    expect(isMadeToOrder(['MTO'])).toBe(true);
    expect(isMadeToOrder(['SAMPLE_ONLY'])).toBe(true);
    expect(isMadeToOrder(['mto', 'Handduk'])).toBe(false);
    expect(isMadeToOrder(null)).toBe(false);
  });
});
