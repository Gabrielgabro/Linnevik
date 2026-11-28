export type Orderability = {
  active: boolean;
  availableForSale: boolean;
  inventoryTracked: boolean;
  inventoryQuantity: number;
  minimumOrderQuantity: number;
  orderIncrement: number;
  sku: string;
};

export class CartRuleError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'INVALID_QUANTITY'
      | 'NOT_FOR_SALE'
      | 'BELOW_MINIMUM'
      | 'INVALID_INCREMENT'
      | 'INSUFFICIENT_STOCK'
  ) {
    super(message);
    this.name = 'CartRuleError';
  }
}

/** Högsta antal på en rad (§5.3). */
export const MAX_LINE_QUANTITY = 10_000;

/**
 * Beställningsvara (§2.1). `MTO` och `SAMPLE_ONLY` betyder samma sak, och
 * detta är det enda stället som känner till taggarnas namn.
 */
export function isMadeToOrder(tags: readonly string[] | null | undefined): boolean {
  return Boolean(tags?.includes('MTO') || tags?.includes('SAMPLE_ONLY'));
}

/** MTO and sample-only products use the quote/sample channel, never the cart. */
export function assertCartProductChannel(tags: string[] | null, sku: string): void {
  if (isMadeToOrder(tags)) {
    throw new CartRuleError(`${sku} går bara att beställa som prov eller offert.`, 'NOT_FOR_SALE');
  }
}

export function assertOrderable(variant: Orderability, quantity: number): void {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_LINE_QUANTITY) {
    throw new CartRuleError(`Ogiltigt antal för ${variant.sku}.`, 'INVALID_QUANTITY');
  }
  if (!variant.active || !variant.availableForSale) {
    throw new CartRuleError(`${variant.sku} går inte att beställa.`, 'NOT_FOR_SALE');
  }
  if (quantity < variant.minimumOrderQuantity) {
    throw new CartRuleError(
      `${variant.sku} har minsta beställningsantal ${variant.minimumOrderQuantity}.`,
      'BELOW_MINIMUM'
    );
  }
  if ((quantity - variant.minimumOrderQuantity) % variant.orderIncrement !== 0) {
    throw new CartRuleError(
      `${variant.sku} måste beställas i steg om ${variant.orderIncrement} från ${variant.minimumOrderQuantity}.`,
      'INVALID_INCREMENT'
    );
  }
  if (variant.inventoryTracked && quantity > variant.inventoryQuantity) {
    throw new CartRuleError(
      `Det finns bara ${variant.inventoryQuantity} av ${variant.sku} i lager.`,
      'INSUFFICIENT_STOCK'
    );
  }
}

/**
 * Varför en rad som redan ligger i korgen inte går att köpa just nu, eller
 * `null`. Samma prövning som när raden läggs dit, så att korgen kan säga det
 * direkt och inte först i kassan (§5.2).
 */
export function lineProblem(
  line: Orderability & { tags: string[] | null },
  quantity: number
): CartRuleError['code'] | null {
  try {
    assertCartProductChannel(line.tags, line.sku);
    assertOrderable(line, quantity);
    return null;
  } catch (error) {
    if (error instanceof CartRuleError) return error.code;
    throw error;
  }
}
