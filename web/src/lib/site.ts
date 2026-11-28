export const SITE_URL = 'https://www.linnevik.se';

export const SITE_NAME = 'Linnevik';
export const SITE_EMAIL = 'info@linnevik.se';
export const SITE_TELEPHONE = '+46738970239';
export const SITE_LOGO_URL = `${SITE_URL}/brand/logo_in_black.svg`;

/**
 * En adress på samma värd som anropet kom till. Kassans tillbakalänkar ska
 * leda tillbaka dit köparen var: lokalt, i en förhandsversion eller i
 * produktionen. Förr ledde de alltid till produktionen, där en testorders
 * kvittosida inte finns (plan.md, H15).
 */
export function urlOnSameHost(request: { url: string }, path: string): string {
  return `${new URL(request.url).origin}/${path.replace(/^\/+/, '')}`;
}

export function getSiteUrl(path = '') {
  const normalizedPath = path === '/' ? '' : path.replace(/^\/+/, '');
  return normalizedPath ? `${SITE_URL}/${normalizedPath}` : SITE_URL;
}
