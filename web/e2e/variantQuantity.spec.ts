import { expect, test } from '@playwright/test';

/**
 * §5: korgen prövar antalet mot den valda variantens minsta antal och steg.
 * Förr rundade produktsidan med produktens strängaste regel, så 70 × 140
 * (steg om 8) gick bara att köpa i steg om 24 (plan.md, H12).
 */
test('antalet följer den valda variantens steg', async ({ page }) => {
  await page.goto('/sv/products/frottehandduk-nevada');
  await page.getByRole('button', { name: '70 x 140' }).first().click();
  const quantity = page.locator('input[type="number"]').first();
  await expect(quantity).toHaveAttribute('step', '8');
  await quantity.fill('16');
  await quantity.blur();
  await expect(page.getByText(/Justerat till/)).toHaveCount(0);
  const added = page.waitForResponse(response => /\/api\/store\/cart\/[^/]+\/items$/.test(response.url()));
  await page.getByRole('button', { name: 'Lägg i varukorgen' }).click();
  expect((await added).ok()).toBe(true);
  await expect(page.locator('p[role="alert"]')).toHaveCount(0);

  await page.goto('/sv/cart');
  await expect(page.getByText('Vit / 70 x 140')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Minska antal' }).locator('xpath=following-sibling::*[1]')).toHaveText('16');
});
