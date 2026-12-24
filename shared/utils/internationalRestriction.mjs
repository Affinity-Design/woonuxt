// Products that may only be delivered within the US and Canada (liquids awaiting carrier approval).
// proskatersplace.ca charges the card before WooCommerce sees the order, so it needs its own check.
// Keep this list the same as InternationalRestriction.php in the FlavorCloud plugin (psp-theme repo).
export const DOMESTIC_ONLY_PRODUCT_IDS = [97295, 97346, 97730, 98320, 114285, 159945];
const DOMESTIC_COUNTRIES = ['US', 'CA'];

/**
 * Names of items that cannot go to this country. An unknown country returns nothing:
 * checkout already refuses an incomplete address.
 * @param {string | null | undefined} country Two-letter delivery country.
 * @param {Array<{productId?: number | null, variationId?: number | null, name?: string | null}>} items
 * @returns {string[]}
 */
export function getItemsNotShippableTo(country, items) {
  const code = String(country ?? '')
    .trim()
    .toUpperCase();
  if (!code || DOMESTIC_COUNTRIES.includes(code)) return [];
  const names = (items ?? [])
    .filter((item) => DOMESTIC_ONLY_PRODUCT_IDS.includes(Number(item?.productId)) || DOMESTIC_ONLY_PRODUCT_IDS.includes(Number(item?.variationId)))
    .map((item) => item.name || 'this item');
  return [...new Set(names)];
}
