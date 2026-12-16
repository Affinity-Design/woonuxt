import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFallbackSummaryInvoiceRequest,
  parseWooCommercePriceNumber,
  reconcileHelcimInvoiceAmount,
  resolveOrderShippingLineTotal,
  resolveOrderSummaryTaxField,
} from '../shared/utils/checkoutShippingTax.mjs';

test('parseWooCommercePriceNumber parses HTML-formatted CAD strings and raw decimals', () => {
  assert.equal(parseWooCommercePriceNumber('$15.00&nbsp;CAD'), 15);
  assert.equal(parseWooCommercePriceNumber('<span>CA$1,234.56</span>'), 1234.56);
  assert.equal(parseWooCommercePriceNumber('28.74'), 28.74);
  assert.equal(parseWooCommercePriceNumber(null), 0);
  assert.equal(parseWooCommercePriceNumber(''), 0);
});

test('resolveOrderShippingLineTotal keeps tax-exclusive WPGraphQL shippingTotal intact (never double-strips shippingTax)', () => {
  // Real orders from Nov-Dec 2026: WPGraphQL Cart.shippingTotal comes from WC_Cart::get_shipping_total()
  // which is ALREADY tax-exclusive even when shipping methods are taxable.
  // Order #500049599 (QC 14.975%): $15.00 shipping, $2.25 shipping tax -> must send "15.00", NOT "12.75"
  assert.equal(resolveOrderShippingLineTotal('$15.00&nbsp;CAD'), '15.00');
  // Order #500049768 (ON 13% HST): $18.00 shipping, $2.34 shipping tax -> must send "18.00", NOT "15.66"
  assert.equal(resolveOrderShippingLineTotal('$18.00&nbsp;CAD'), '18.00');
  // Free shipping / Store Pickup
  assert.equal(resolveOrderShippingLineTotal('$0.00&nbsp;CAD'), '0.00');
  assert.equal(resolveOrderShippingLineTotal(null), '0.00');
});

test('resolveOrderSummaryTaxField hides shipping tax before address confirmation and shows totalTax after', () => {
  // QC cart: $9.99 item ($1.50 contentsTax) + $15.00 shipping ($2.25 shippingTax) = $3.75 totalTax
  const quebecCart = {
    totalTax: '$3.75&nbsp;CAD',
    contentsTax: '$1.50&nbsp;CAD',
  };

  // Before shipping address is confirmed: show item tax only
  assert.equal(
    resolveOrderSummaryTaxField({showShippingRates: false, ...quebecCart}),
    '$1.50&nbsp;CAD',
  );

  // After shipping address is confirmed: show full tax (items + shipping)
  assert.equal(
    resolveOrderSummaryTaxField({showShippingRates: true, ...quebecCart}),
    '$3.75&nbsp;CAD',
  );

  // Graceful fallback if contentsTax is unavailable on an older cart payload
  assert.equal(
    resolveOrderSummaryTaxField({showShippingRates: false, totalTax: '$2.86&nbsp;CAD', contentsTax: undefined}),
    '$2.86&nbsp;CAD',
  );
});

test('reconcileHelcimInvoiceAmount matches exact totals for ON, QC, AB taxable shipping carts', () => {
  // Order #500049599 (QC 14.975%): 9.99 + 15.00 + 3.75 = 28.74
  const quebecResult = reconcileHelcimInvoiceAmount({cartTotal: 28.74, computedInvoiceTotal: 28.74});
  assert.equal(quebecResult.useInvoiceRequest, true);
  assert.equal(quebecResult.chargeAmount, 28.74);
  assert.equal(quebecResult.adjustedForRounding, false);
  assert.equal(quebecResult.skippedDueToDrift, false);

  // Order #500049768 (ON 13%): 21.99 + 18.00 + 5.20 = 45.19
  const ontarioResult = reconcileHelcimInvoiceAmount({cartTotal: 45.19, computedInvoiceTotal: 45.19});
  assert.equal(ontarioResult.useInvoiceRequest, true);
  assert.equal(ontarioResult.chargeAmount, 45.19);

  // Order #500049765 (AB 5%): 70.99 + 15.00 + 4.30 = 90.29
  const albertaResult = reconcileHelcimInvoiceAmount({cartTotal: 90.29, computedInvoiceTotal: 90.29});
  assert.equal(albertaResult.useInvoiceRequest, true);
  assert.equal(albertaResult.chargeAmount, 90.29);
});

test('reconcileHelcimInvoiceAmount reconciles tiny rounding drift <= $0.05 but refuses to overwrite cart total on larger drift', () => {
  const pennyRounding = reconcileHelcimInvoiceAmount({cartTotal: 45.19, computedInvoiceTotal: 45.20});
  assert.equal(pennyRounding.useInvoiceRequest, true);
  assert.equal(pennyRounding.chargeAmount, 45.2);
  assert.equal(pennyRounding.adjustedForRounding, true);
  assert.equal(pennyRounding.skippedDueToDrift, false);

  // Material drift (e.g. $2.25 shipping tax discrepancy): must NOT overwrite cartTotal
  const materialDrift = reconcileHelcimInvoiceAmount({cartTotal: 28.74, computedInvoiceTotal: 26.49});
  assert.equal(materialDrift.useInvoiceRequest, false);
  assert.equal(materialDrift.chargeAmount, 28.74);
  assert.equal(materialDrift.adjustedForRounding, false);
  assert.equal(materialDrift.skippedDueToDrift, true);
});

test('buildFallbackSummaryInvoiceRequest preserves attempt invoiceNumber with matching total', () => {
  const summaryInvoice = buildFallbackSummaryInvoiceRequest({
    chargeAmount: 28.74,
    invoiceNumber: 'PSP-1234ABCD5678EF90',
  });
  assert.deepEqual(summaryInvoice, {
    invoiceNumber: 'PSP-1234ABCD5678EF90',
    lineItems: [
      {
        description: 'ProSkaters Place Order',
        quantity: 1,
        price: 28.74,
        total: 28.74,
      },
    ],
  });

  // Returns null when no invoiceNumber exists to preserve
  assert.equal(buildFallbackSummaryInvoiceRequest({chargeAmount: 28.74, invoiceNumber: ''}), null);
  assert.equal(buildFallbackSummaryInvoiceRequest({chargeAmount: 28.74, invoiceNumber: undefined}), null);
});
