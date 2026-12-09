// server/api/helcim.post.ts
import {defineEventHandler, createError, readBody} from 'h3';
import {getSafeErrorLogDetails, getSafePaymentErrorMessage} from '#shared/utils/publicErrorMessages.mjs';
import {buildFallbackSummaryInvoiceRequest, reconcileHelcimInvoiceAmount} from '#shared/utils/checkoutShippingTax.mjs';

// Types for Helcim line items
interface HelcimLineItem {
  description: string;
  quantity: number;
  price: number;
  total: number; // Required by Helcim API - price * quantity
  sku?: string;
}

interface HelcimCustomerRequest {
  customerCode?: string;
  contactName?: string;
  email?: string;
  businessName?: string;
  cellPhone?: string;
  billingAddress?: {
    name?: string;
    street1?: string;
    street2?: string;
    city?: string;
    province?: string;
    country?: string;
    postalCode?: string;
  };
}

// Types for Helcim Level 3 processing tax object (optional)
interface HelcimTax {
  amount: number;
  details?: string; // e.g., "GST 5%", "HST 13%", "Canadian Sales Tax"
}

// Helcim shipping address object
interface HelcimShippingAddress {
  name: string; // Required by Helcim
  street1: string;
  street2?: string;
  city?: string;
  province?: string;
  country: string; // 3-letter ISO code (CAN, USA, etc.)
  postalCode: string;
}

// Helcim shipping object per API docs
// When using object format, address is REQUIRED
interface HelcimShipping {
  amount: number;
  details: string; // Shipping method name - REQUIRED when using object format
  address: HelcimShippingAddress; // REQUIRED when using object format
}

interface HelcimInvoiceRequest {
  invoiceNumber?: string;
  lineItems?: HelcimLineItem[];
  shipping?: number | HelcimShipping; // Simple number OR full object with address
  tax?: number | HelcimTax; // Simple number OR object with details
  discount?: number;
}

const CUSTOMER_SERVICE_EMAIL = 'customerservice@proskatersplace.com';

export default defineEventHandler(async (event) => {
  const runtimeConfig = useRuntimeConfig();
  const helcimApiToken = runtimeConfig.helcimApiToken;

  // Ensure the API token is present
  if (!helcimApiToken) {
    throw createError({
      statusCode: 500,
      statusMessage: 'The payment service is temporarily unavailable. Please try again later.',
    });
  }

  const body = await readBody(event);
  const {
    action,
    amount,
    currency = 'CAD',
    paymentType = 'purchase',
    lineItems,
    shippingAmount,
    shippingMethod,
    taxAmount,
    discountAmount,
    customerInfo,
    invoiceNumber,
    // Client-minted id for this checkout attempt (stable across reload/retry of the same cart).
    // Used to hard-block issuing a second charge token for an attempt that already charged.
    checkoutAttemptId,
  } = body;

  try {
    // Handle different Helcim actions
    switch (action) {
      case 'initialize':
        if (!amount) {
          throw createError({
            statusCode: 400,
            statusMessage: 'Amount is required for Helcim initialization',
          });
        }

        // Trace id correlates this outbound invoice payload with any later charge failure.
        // These rejections leave NO record in Helcim or Woo, so this is our only diagnostic
        // link. See docs/helcim-cc-rejection-critical-patch.md.
        const traceId = `helcim-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

        console.log(`[DEBUG Server] Helcim API request:`, {
          receivedAmount: amount,
          receivedAmountType: typeof amount,
          convertedAmount: Number(amount),
          currency: currency,
          paymentType: paymentType,
          hasLineItems: !!lineItems,
          lineItemCount: lineItems?.length || 0,
          shippingMethod: shippingMethod || 'Not selected',
        });

        // HelcimCard now sends dollars directly, so use as-is
        const amountInDollars = Number(amount);

        console.log(`[DEBUG Server] Using amount in dollars for Helcim API:`, {
          receivedDollars: amount,
          finalAmountInDollars: amountInDollars,
        });

        // Convert 2-letter country code to 3-letter (Helcim requires ISO alpha-3)
        // Defined early so it can be used in both shipping and customer sections
        const countryTo3Letter = (code: string | undefined): string => {
          const map: Record<string, string> = {
            CA: 'CAN',
            US: 'USA',
            MX: 'MEX',
            GB: 'GBR',
            UK: 'GBR',
            AU: 'AUS',
            FR: 'FRA',
            DE: 'DEU',
            IT: 'ITA',
            ES: 'ESP',
            NL: 'NLD',
            BE: 'BEL',
            CH: 'CHE',
            AT: 'AUT',
            SE: 'SWE',
            NO: 'NOR',
            DK: 'DNK',
            FI: 'FIN',
            IE: 'IRL',
            NZ: 'NZL',
            JP: 'JPN',
            CN: 'CHN',
            IN: 'IND',
            BR: 'BRA',
            AR: 'ARG',
          };
          const upper = (code || 'CA').toUpperCase();
          return map[upper] || (upper.length === 3 ? upper : 'CAN');
        };

        // Build the request body for Helcim
        const helcimRequestBody: any = {
          paymentType: paymentType,
          amount: amountInDollars, // Amount in dollars
          currency: currency,
          // Digital wallets (Google Pay, Apple Pay) are disabled by default per Helcim docs
          // DO NOT include digitalWallet parameter - if they still show, disable in Helcim dashboard
        };
        const hasDiscount = Number(discountAmount) > 0;

        // Add invoiceRequest with line items if provided
        // This creates an invoice in Helcim with order details
        if (lineItems && Array.isArray(lineItems) && lineItems.length > 0 && !hasDiscount) {
          const formattedLineItems: HelcimLineItem[] = lineItems.map((item: any) => {
            const qty = Number(item.quantity) || 1;
            const unitPrice = Number(item.price) || 0;
            const lineTotal = Number(item.total) || qty * unitPrice;
            return {
              description: item.description || item.name || 'Product',
              quantity: qty,
              price: unitPrice,
              total: parseFloat(lineTotal.toFixed(2)), // Required by Helcim
              ...(item.sku && {sku: item.sku}),
            };
          });

          // Build invoice request
          const invoiceRequest: HelcimInvoiceRequest = {
            lineItems: formattedLineItems,
          };

          // Stamp the attempt-derived invoice number so the charge itself carries the purchase
          // identity. This is what lets the pre-charge guard above (and order recovery) ask
          // HELCIM whether this attempt already paid — independent of our own storage.
          const attemptInvoiceNumber = await deriveAttemptInvoiceNumber(checkoutAttemptId);
          if (attemptInvoiceNumber) {
            invoiceRequest.invoiceNumber = attemptInvoiceNumber;
          } else if (invoiceNumber) {
            invoiceRequest.invoiceNumber = invoiceNumber;
          }

          // Add shipping - use full object with address if available (for Level 2/3 processing)
          // Otherwise fall back to simple number
          const shippingAmountNum = Number(shippingAmount) || 0;
          const billingAddr = customerInfo?.billingAddress;
          const customerName = customerInfo?.name?.trim() || 'Customer';
          const hasShippingAddress = billingAddr?.address1?.trim() && billingAddr?.postcode?.trim();

          if (shippingAmountNum > 0 || shippingMethod) {
            if (hasShippingAddress) {
              // Use full shipping object with address for Level 2/3 processing benefits
              invoiceRequest.shipping = {
                amount: shippingAmountNum,
                details: shippingMethod || 'Standard Shipping',
                address: {
                  name: customerName, // Required by Helcim
                  street1: billingAddr.address1.trim(),
                  street2: billingAddr.address2 || '',
                  city: billingAddr.city || '',
                  province: billingAddr.state || '',
                  country: countryTo3Letter(billingAddr.country),
                  postalCode: billingAddr.postcode.trim(),
                },
              };
              console.log('[Helcim API] Using full shipping object with address for Level 2/3 processing');
            } else if (shippingAmountNum > 0) {
              // Fall back to simple number if no address available
              invoiceRequest.shipping = shippingAmountNum;
              // Add shipping method as a comment line item for visibility
              if (shippingMethod) {
                formattedLineItems.push({
                  description: `Shipping Method: ${shippingMethod}`,
                  quantity: 1,
                  price: 0,
                  total: 0,
                });
              }
              console.log('[Helcim API] Using simple shipping amount (no address available yet)');
            }
          }

          // Add tax - use full object with details if we have address (Level 2/3 processing)
          // Otherwise use simple number
          if (taxAmount && Number(taxAmount) > 0) {
            if (hasShippingAddress) {
              invoiceRequest.tax = {
                amount: Number(taxAmount),
                details: 'Canadian Sales Tax',
              };
            } else {
              invoiceRequest.tax = Number(taxAmount);
            }
          }

          // Add discount if provided
          if (discountAmount && Number(discountAmount) > 0) {
            invoiceRequest.discount = Number(discountAmount);
          }

          helcimRequestBody.invoiceRequest = invoiceRequest;

          // CRITICAL: Helcim requires payment amount === invoice total.
          // "When you use the invoice request functionality to create a new record,
          //  the payment amount and the total of your invoice line items must be the same."
          // Ref: https://devdocs.helcim.com/docs/managing-customers-and-invoices-through-helcimpayjs
          //
          // Because each component (line items, tax, shipping, discount) is independently
          // converted to CAD with rounding, the sum can differ from the independently-rounded
          // cart total. We MUST reconcile them here.
          const invoiceLineItemsTotal = formattedLineItems.reduce((sum: number, item: HelcimLineItem) => sum + item.total, 0);
          const invoiceShippingAmount =
            typeof invoiceRequest.shipping === 'number' ? invoiceRequest.shipping : (invoiceRequest.shipping as HelcimShipping)?.amount || 0;
          const invoiceTaxAmount = typeof invoiceRequest.tax === 'number' ? invoiceRequest.tax : (invoiceRequest.tax as HelcimTax)?.amount || 0;
          const invoiceDiscountAmount = invoiceRequest.discount || 0;

          const computedInvoiceTotal = parseFloat((invoiceLineItemsTotal + invoiceShippingAmount + invoiceTaxAmount - invoiceDiscountAmount).toFixed(2));

          console.log('[Helcim API] Invoice total reconciliation:', {
            lineItemsTotal: invoiceLineItemsTotal,
            shipping: invoiceShippingAmount,
            tax: invoiceTaxAmount,
            discount: invoiceDiscountAmount,
            computedInvoiceTotal,
            originalAmount: amountInDollars,
            mismatch: Math.abs(computedInvoiceTotal - amountInDollars).toFixed(4),
          });

          // Reconcile minor rounding drift (<= $0.05) so Helcim accepts the invoiceRequest.
          // If drift exceeds $0.05, NEVER silently override the authoritative WooCommerce cart total —
          // drop invoiceRequest and charge amountInDollars directly (same as discounted orders).
          const invoiceReconciliation = reconcileHelcimInvoiceAmount({
            cartTotal: amountInDollars,
            computedInvoiceTotal,
          });

          if (invoiceReconciliation.skippedDueToDrift) {
            const fallbackInvoiceRequest = buildFallbackSummaryInvoiceRequest({
              chargeAmount: invoiceReconciliation.chargeAmount,
              invoiceNumber: invoiceRequest.invoiceNumber,
            });
            console.warn(
              `[Helcim API] ⚠️ MATERIAL AMOUNT MISMATCH DETECTED (${invoiceReconciliation.drift.toFixed(2)})! ` +
                `Cart total (${amountInDollars}) ≠ Invoice total (${computedInvoiceTotal}). ` +
                `${fallbackInvoiceRequest ? "Replacing detailed invoice breakdown with summary invoice to preserve attempt invoiceNumber and authoritative cart total." : "Dropping invoiceRequest to preserve authoritative WooCommerce cart total."}`,
            );
            if (fallbackInvoiceRequest) {
              helcimRequestBody.invoiceRequest = fallbackInvoiceRequest;
            } else {
              delete helcimRequestBody.invoiceRequest;
            }
            helcimRequestBody.amount = invoiceReconciliation.chargeAmount;
          } else {
            if (invoiceReconciliation.adjustedForRounding) {
              console.warn(
                `[Helcim API] ⚠️ SMALL ROUNDING MISMATCH DETECTED! ` +
                  `Cart total (${amountInDollars}) ≠ Invoice total (${computedInvoiceTotal}). ` +
                  `Adjusting payment amount to match invoice to prevent "Could not complete CC transaction" error.`,
              );
              helcimRequestBody.amount = invoiceReconciliation.chargeAmount;
            }

            console.log('[Helcim API] Including invoice with line items:', {
              lineItemCount: formattedLineItems.length,
              lineItems: formattedLineItems,
              shipping: invoiceRequest.shipping,
              tax: invoiceRequest.tax,
              discount: invoiceRequest.discount,
              reconciledAmount: helcimRequestBody.amount,
            });
          }
        } else if (lineItems && Array.isArray(lineItems) && lineItems.length > 0 && hasDiscount) {
          // Helcim requires newly-created invoice line totals to exactly match the payment amount.
          // Coupon orders have tax/discount rounding handled by Woo, so charge the final amount only.
          console.log('[Helcim API] Skipping invoiceRequest for discounted checkout to avoid Helcim invoice total rejection', {
            lineItemCount: lineItems.length,
            chargeAmount: helcimRequestBody.amount,
            discountAmount: Number(discountAmount) || 0,
            taxAmount: Number(taxAmount) || 0,
            shippingAmount: Number(shippingAmount) || 0,
          });
        }

        // Add customer information ONLY if user has filled in required details
        // Don't send empty/placeholder data - causes Helcim API errors
        if (customerInfo) {
          const contactName = customerInfo.name?.trim();
          const email = customerInfo.email?.trim();
          const billingAddr = customerInfo.billingAddress;
          const street1 = billingAddr?.address1?.trim();
          const postalCode = billingAddr?.postcode?.trim();

          // Only include customerRequest if we have REAL data (not empty form fields)
          // Required: contactName OR email, AND street1 AND postalCode
          const hasName = contactName && contactName.length > 0;
          const hasEmail = email && email.length > 0;
          const hasAddress = street1 && street1.length > 0 && postalCode && postalCode.length > 0;

          if ((hasName || hasEmail) && hasAddress) {
            const customerRequest: HelcimCustomerRequest = {};

            // Use name if available, otherwise email
            customerRequest.contactName = hasName ? contactName : email;

            // Always send email as its own field for Helcim customer matching
            if (hasEmail) {
              customerRequest.email = email;
            }

            // NOTE: Do NOT send customerCode - it causes "customer already exists" errors
            // for returning customers. Helcim will match customers by email automatically
            // or create new ones without requiring a unique customerCode.

            if (customerInfo.phone?.trim()) {
              customerRequest.cellPhone = customerInfo.phone.trim();
            }

            // Add billing address (we know required fields are present)
            // Convert country to 3-letter code (Helcim requirement)
            customerRequest.billingAddress = {
              name: customerRequest.contactName!,
              street1: street1!,
              street2: billingAddr?.address2 || '',
              city: billingAddr?.city || '',
              province: billingAddr?.state || '',
              country: countryTo3Letter(billingAddr?.country),
              postalCode: postalCode!,
            };

            helcimRequestBody.customerRequest = customerRequest;
            console.log('[Helcim API] Customer details included in the provider request. Customer values were withheld.');
          } else {
            console.log('[Helcim API] Skipping customerRequest - user has not filled in required details yet', {
              hasName,
              hasEmail,
              hasAddress,
            });
          }
        }

        // Note: For Level 2 processing, use top-level taxAmount
        // ONLY set top-level taxAmount if we did NOT include it in invoiceRequest
        // Sending both can cause Helcim to double-count tax in its amount validation
        if (taxAmount && Number(taxAmount) > 0 && !helcimRequestBody.invoiceRequest?.tax) {
          helcimRequestBody.taxAmount = Number(taxAmount);
        } else if (taxAmount && Number(taxAmount) > 0 && helcimRequestBody.invoiceRequest?.tax) {
          console.log('[Helcim API] Skipping top-level taxAmount - already included in invoiceRequest.tax to avoid double-counting');
        }

        // Duplicate-charge guard: block before asking Helcim for a new checkout token.
        // If the same cart was successfully charged moments ago, issuing another token gives
        // the customer a path to a second real charge. Fail open if KV is unavailable.
        // Three signals, strongest first:
        //   1. checkoutAttemptId — exact match on the client-minted attempt id (survives reload,
        //      immune to the amount/line-item drift that can defeat the fingerprint).
        //   2. fingerprint (email+amount+items) — catches clients without an attempt id.
        //   3. Helcim itself — the attempt id is stamped into each charge's invoice number
        //      (see below), so Helcim's transaction log answers "did this attempt already pay?"
        //      even when every KV/D1 record is stale, wiped, or unbound. This is the layer the
        //      2026-08-03 triple-charge (orders 500048481/84/87) proved we were missing.
        try {
          const recent =
            (await findRecentAttemptChargeStrong(event, checkoutAttemptId)) ||
            (await findRecentCharge({
              email: customerInfo?.email,
              amount: amountInDollars,
              lineItems,
            })) ||
            (await (async () => {
              const helcimCharge = await findHelcimChargeForAttempt(helcimApiToken as string, checkoutAttemptId);
              if (!helcimCharge) return null;
              return {
                transactionId: helcimCharge.transactionId,
                minutesAgo: minutesSinceHelcimDate(helcimCharge.dateCreated),
                at: helcimCharge.dateCreated || new Date().toISOString(),
              };
            })());

          if (recent) {
            const recentChargeWarning = {transactionId: recent.transactionId, minutesAgo: recent.minutesAgo, at: recent.at};
            console.warn('[Helcim Guard] Recent matching charge found before initialize — blocking duplicate token', {
              traceId,
              ...recentChargeWarning,
            });

            await logCheckoutFailure(event, {
              stage: 'duplicate_block',
              reason: `Blocked issuing a new charge token — matching charge ${recent.minutesAgo} min ago`,
              transactionId: recent.transactionId,
              checkoutAttemptId,
              email: customerInfo?.email,
              cartTotal: amountInDollars,
              requestId: traceId,
            });

            return {
              success: false,
              duplicateChargeBlocked: true,
              traceId,
              recentChargeWarning,
              error: {
                message: `A matching payment appears to have gone through recently. Please check your email for an order confirmation or contact ${CUSTOMER_SERVICE_EMAIL} before trying again.`,
                code: 'recent_charge_detected',
                statusCode: 409,
              },
            };
          }
        } catch (guardError: any) {
          console.warn('[Helcim Guard] pre-initialize duplicate check failed; continuing. Sensitive details were withheld.');
        }

        // Concise, greppable trace line: pairs with the client failure beacon (/api/helcim-log)
        // via traceId so Phase 2 can see exactly what we sent vs. what Helcim rejected.
        console.log('[Helcim Trace]', {
          traceId,
          chargeAmount: helcimRequestBody.amount,
          currency,
          hasInvoice: !!helcimRequestBody.invoiceRequest,
          lineItemCount: Array.isArray(lineItems) ? lineItems.length : 0,
          taxAmount: Number(taxAmount) || 0,
          shippingAmount: Number(shippingAmount) || 0,
          discountAmount: Number(discountAmount) || 0,
          hasCoupon: (Number(discountAmount) || 0) > 0,
        });

        const initializeWithHelcim = (requestBody: any) =>
          fetch('https://api.helcim.com/v2/helcim-pay/initialize', {
            method: 'POST',
            headers: {
              accept: 'application/json',
              'api-token': helcimApiToken as string,
              'content-type': 'application/json',
            },
            body: JSON.stringify(requestBody),
          });

        let response = await initializeWithHelcim(helcimRequestBody);

        // If Helcim rejects an initialize that carries our attempt-derived invoice number (e.g.
        // an earlier initialize of this same attempt already created that invoice), do NOT fail
        // the checkout. First re-confirm the attempt hasn't already PAID (a paid invoice must
        // block, not retry); otherwise retry once without the stamp — the KV/D1 guard layers
        // still cover that charge, we just lose the Helcim-side lookup for it.
        const stampedInvoiceNumber = helcimRequestBody.invoiceRequest?.invoiceNumber;
        const expectedAttemptInvoiceNumber = !response.ok && stampedInvoiceNumber ? await deriveAttemptInvoiceNumber(checkoutAttemptId) : null;
        if (!response.ok && stampedInvoiceNumber && stampedInvoiceNumber === expectedAttemptInvoiceNumber) {
          const rejectionText = await response.text().catch(() => '');
          console.warn(`[Helcim API] Initialize rejected with attempt invoice number (${response.status}) — re-checking charge state`, {
            traceId,
            responseBodyReceived: !!rejectionText,
          });

          const paidCharge = await findHelcimChargeForAttempt(helcimApiToken as string, checkoutAttemptId);
          if (paidCharge) {
            const recentChargeWarning = {
              transactionId: paidCharge.transactionId,
              minutesAgo: minutesSinceHelcimDate(paidCharge.dateCreated),
              at: paidCharge.dateCreated || new Date().toISOString(),
            };
            console.warn('[Helcim Guard] Attempt already paid (found during initialize rejection) — blocking duplicate token', {
              traceId,
              ...recentChargeWarning,
            });
            await logCheckoutFailure(event, {
              stage: 'duplicate_block',
              reason: 'Blocked at initialize rejection — Helcim already holds an approved charge for this attempt',
              transactionId: paidCharge.transactionId,
              checkoutAttemptId,
              email: customerInfo?.email,
              cartTotal: amountInDollars,
              requestId: traceId,
            });
            return {
              success: false,
              duplicateChargeBlocked: true,
              traceId,
              recentChargeWarning,
              error: {
                message: `A matching payment appears to have gone through recently. Please check your email for an order confirmation or contact ${CUSTOMER_SERVICE_EMAIL} before trying again.`,
                code: 'recent_charge_detected',
                statusCode: 409,
              },
            };
          }

          delete helcimRequestBody.invoiceRequest.invoiceNumber;
          console.warn('[Helcim API] Retrying initialize without invoice number (attempt stays covered by KV/D1 guard layers)', {traceId});
          response = await initializeWithHelcim(helcimRequestBody);
        }

        if (!response.ok) {
          await response.text().catch(() => '');
          console.error(`[Helcim API] HTTP request failed with status ${response.status}. Sensitive details were withheld.`);
          throw new Error('Payment initialization failed');
        }

        const data = await response.json();

        console.log('[DEBUG Server] Helcim API response:', {
          hasCheckoutToken: !!data.checkoutToken,
          hasSecretToken: !!data.secretToken,
          sentAmount: amountInDollars,
          hadLineItems: !!lineItems,
        });

        return {
          success: true,
          checkoutToken: data.checkoutToken,
          secretToken: data.secretToken,
          traceId,
        };

      case 'validate':
        // Ensure this runs only on server-side
        if (process.client || typeof window !== 'undefined') {
          throw createError({
            statusCode: 500,
            statusMessage: 'Validation must run server-side only',
          });
        }

        const {transactionData, secretToken} = body;

        if (!transactionData || !secretToken) {
          throw createError({
            statusCode: 400,
            statusMessage: 'Transaction data and secret token are required for validation',
          });
        }

        try {
          // The hash should be calculated from the data object + secret token
          // Helcim response structure: {"data":{"hash":"...","data":{"transactionId":"..."}}}
          const dataToHash = transactionData.data?.data || transactionData.data || transactionData;
          const cleanedJsonData = JSON.stringify(dataToHash);

          // Web Crypto — node:crypto's createHash is an unimplemented stub on the Workers
          // runtime (took checkout down 2026-08-05); sha256Hex works on Workers and Node.
          const expectedHash = await sha256Hex(cleanedJsonData + secretToken);

          const receivedHash = transactionData.data?.hash || transactionData.hash;
          const isValid = expectedHash === receivedHash;

          console.log('[Helcim Validation]', {
            dataStructure: Object.keys(transactionData),
            hasDataProperty: !!transactionData.data,
            hasHashProperty: !!transactionData.hash,
            isValid,
          });

          return {
            success: true,
            isValid,
            transactionId: dataToHash.transactionId,
          };
        } catch (cryptoError: any) {
          console.error('[Helcim Validation] Crypto error:', getSafeErrorLogDetails(cryptoError));
          throw createError({
            statusCode: 500,
            statusMessage: 'Payment validation failed. Please try again.',
          });
        }

      default:
        throw createError({
          statusCode: 400,
          statusMessage: 'Invalid action. Supported actions: initialize, validate',
        });
    }
  } catch (error: any) {
    console.error(`[Helcim API] Error (${action}):`, getSafeErrorLogDetails(error));

    return {
      success: false,
      error: {
        message: getSafePaymentErrorMessage(error),
        code: 'payment_error',
        statusCode: error.statusCode || 500,
      },
    };
  }
});
