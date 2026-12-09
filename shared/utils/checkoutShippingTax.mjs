// Shared checkout shipping-tax helpers used by OrderSummary, Helcim payment initialization,
// and admin order creation. Pure functions so they can be verified directly with node:test.

const DEFAULT_MAX_INVOICE_ROUNDING_DRIFT = 0.05;

/**
 * Parses a WooCommerce formatted or numeric price string into a finite number.
 * Handles HTML entities, tags, currency symbols, and thousands separators.
 */
export function parseWooCommercePriceNumber(priceValue) {
  if (priceValue === null || priceValue === undefined) return 0;
  const cleanedText = String(priceValue)
    .replace(/<[^>]*>/g, '')
    .replace(/&#36;/g, '$')
    .replace(/&nbsp;/g, ' ')
    .replace(/[^0-9.-]/g, '');
  const parsedNumber = Number.parseFloat(cleanedText);
  return Number.isFinite(parsedNumber) ? parsedNumber : 0;
}

/**
 * Resolves the tax-exclusive shipping line total sent to WooCommerce `createOrder`.
 *
 * WPGraphQL for eCommerce 1.0+ resolves `Cart.shippingTotal` directly from
 * `WC_Cart::get_shipping_total()`, which is ALWAYS tax-exclusive (even when
 * Canadian shipping methods have `tax_status = "taxable"`). Subtracting
 * `Cart.shippingTax` from `Cart.shippingTotal` would double-strip tax and
 * under-report shipping on the WooCommerce order.
 */
export function resolveOrderShippingLineTotal(shippingTotal) {
  const shippingAmount = parseWooCommercePriceNumber(shippingTotal);
  return Math.max(0, shippingAmount).toFixed(2);
}

/**
 * Chooses which cart tax string to display in OrderSummary.
 *
 * Before the shopper confirms their shipping address (`showShippingRates === false`),
 * WooCommerce may still hold shipping tax from a pre-filled or default address inside
 * `cart.totalTax`. Show product-only tax (`contentsTax`) until shipping rates are
 * confirmed, then show `totalTax` (product tax + shipping tax).
 */
export function resolveOrderSummaryTaxField({showShippingRates, totalTax, contentsTax}) {
  if (showShippingRates) {
    return totalTax ?? contentsTax ?? null;
  }

  if (contentsTax !== null && contentsTax !== undefined && String(contentsTax).trim() !== '') {
    return contentsTax;
  }

  return totalTax ?? null;
}

/**
 * Reconciles the Helcim payment amount against the computed invoice breakdown.
 *
 * Helcim requires `amount === lineItems + shipping + tax - discount` whenever
 * `invoiceRequest` is sent. Small rounding drift (<= $0.05) can safely adjust
 * the charge amount to match the invoice; larger drift must NEVER silently
 * overwrite the authoritative WooCommerce `cart.rawTotal` — instead drop
 * `invoiceRequest` and charge `cartTotal` directly (matching discounted orders).
 */
export function reconcileHelcimInvoiceAmount({cartTotal, computedInvoiceTotal, maxRoundingDrift = DEFAULT_MAX_INVOICE_ROUNDING_DRIFT}) {
  const normalizedCartTotal = Number.parseFloat(Number(cartTotal || 0).toFixed(2));
  const normalizedInvoiceTotal = Number.parseFloat(Number(computedInvoiceTotal || 0).toFixed(2));
  const drift = Number.parseFloat(Math.abs(normalizedInvoiceTotal - normalizedCartTotal).toFixed(4));

  if (drift <= 0.001) {
    return {
      useInvoiceRequest: true,
      chargeAmount: normalizedCartTotal,
      adjustedForRounding: false,
      skippedDueToDrift: false,
      drift,
    };
  }

  if (drift <= maxRoundingDrift) {
    return {
      useInvoiceRequest: true,
      chargeAmount: normalizedInvoiceTotal,
      adjustedForRounding: true,
      skippedDueToDrift: false,
      drift,
    };
  }

  return {
    useInvoiceRequest: false,
    chargeAmount: normalizedCartTotal,
    adjustedForRounding: false,
    skippedDueToDrift: true,
    drift,
  };
}

/**
 * Builds a minimal single-line Helcim `invoiceRequest` when the detailed breakdown drifts
 * materially from `cart.rawTotal`, preserving the attempt-derived `invoiceNumber` so
 * `findHelcimChargeForAttempt()` and order recovery remain linked to the charge.
 * Returns `null` when there is no `invoiceNumber` to preserve.
 */
export function buildFallbackSummaryInvoiceRequest({chargeAmount, invoiceNumber}) {
  const normalizedInvoiceNumber = typeof invoiceNumber === 'string' ? invoiceNumber.trim() : '';
  if (!normalizedInvoiceNumber) return null;

  const normalizedAmount = Number.parseFloat(Number(chargeAmount || 0).toFixed(2));
  return {
    invoiceNumber: normalizedInvoiceNumber,
    lineItems: [
      {
        description: 'ProSkaters Place Order',
        quantity: 1,
        price: normalizedAmount,
        total: normalizedAmount,
      },
    ],
  };
}
