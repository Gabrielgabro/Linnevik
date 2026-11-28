import { describe, expect, it } from 'vitest';
import { CommerceInputError, parseDiscountInput } from '@/lib/commerceInput';

/**
 * §4.8: en rabattkod kan ha giltighetsdatum och ett antal användningar.
 * Formuläret i admin skickar datumen som ÅÅÅÅ-MM-DD, och de är hela dagar i
 * svensk tid.
 */
describe('parseDiscountInput', () => {
  const base = { code: 'VINTER', title: 'Vinter', kind: 'percentage', value: 10 };

  it('läser ett giltighetsdatum som hela dagar i svensk tid', () => {
    const input = parseDiscountInput({ ...base, startsAt: '2026-12-01', endsAt: '2026-12-31' }, true);
    // Vintertid: svensk midnatt är 23.00 UTC dagen innan.
    expect(input.startsAt?.toISOString()).toBe('2026-11-30T23:00:00.000Z');
    // "Till och med 31 december": koden gäller hela den dagen.
    expect(input.endsAt?.toISOString()).toBe('2026-12-31T23:00:00.000Z');
  });

  it('avvisar ett datum som inte finns och ett slut före starten', () => {
    expect(() => parseDiscountInput({ ...base, endsAt: '2026-02-31' }, true)).toThrow(CommerceInputError);
    expect(() => parseDiscountInput({ ...base, startsAt: '2026-12-10', endsAt: '2026-12-01' }, true)).toThrow(CommerceInputError);
  });

  it('tar bara hela procent från 1 till 100', () => {
    expect(() => parseDiscountInput({ ...base, value: 12.5 }, true)).toThrow(CommerceInputError);
    expect(() => parseDiscountInput({ ...base, value: 0 }, true)).toThrow(CommerceInputError);
    expect(() => parseDiscountInput({ ...base, value: 101 }, true)).toThrow(CommerceInputError);
    expect(parseDiscountInput({ ...base, value: '25' }, true).value).toBe(25);
  });

  it('läser antal användningar, där tomt betyder ingen gräns', () => {
    const input = parseDiscountInput({ ...base, usageLimit: '50', usageLimitPerCustomer: null }, true);
    expect(input).toMatchObject({ usageLimit: 50, usageLimitPerCustomer: null });
    expect(() => parseDiscountInput({ ...base, usageLimit: 0 }, true)).toThrow(CommerceInputError);
  });

  it('låter en ändring av bara status passera', () => {
    expect(parseDiscountInput({ active: false })).toEqual({ active: false });
  });
});
