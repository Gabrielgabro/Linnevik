import { expect, test } from '@playwright/test';

/**
 * §12: en besökare som kommer direkt till /en utan språkkaka ska få
 * registreringens svar på engelska. Förr tog serverns svar språket bara ur
 * kakan och svarade på svenska (plan.md, H6).
 */
test('registreringen svarar på engelska på /en, utan språkkaka', async ({ page, context }) => {
  await context.clearCookies();
  await page.goto('/en/login/create-account');
  await page.locator('input[name="firstName"]').fill('Erik');
  await page.locator('input[name="lastName"]').fill('English');
  await page.locator('input[name="companyName"]').fill('English Test AB');
  await page.locator('input[name="companyRegistrationNumber"]').fill('556016-0681');
  await page.locator('input[name="addressLine1"]').fill('Street 1');
  await page.locator('input[name="postalCode"]').fill('111 22');
  await page.locator('input[name="city"]').fill('Stockholm');
  // Fel kontrollsiffra: bara servern underkänner numret.
  await page.locator('input[name="email"]').fill(`english-${Date.now()}@e2e.linnevik.test`);
  await page.locator('form button[type="submit"]').click();
  await expect(page.getByText('Enter a valid Swedish company number or EU VAT number.')).toBeVisible();
  await expect(page.getByText('Ange ett giltigt svenskt organisationsnummer eller EU-momsnummer.')).toHaveCount(0);
});
