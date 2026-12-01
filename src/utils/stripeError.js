// Keep Stripe secrets, identity payloads and generated request examples out of responses/logs.
export function stripeErrorResponse(error, hasIdempotencyKey = false) {
  const setupCodes = new Set(['non_connect_platform_accounts_v2_access_blocked', 'account_invalid']);
  if (setupCodes.has(error.code)) return {
    status: 503,
    error: 'Stripe Connect is not enabled or accessible for this sandbox. Complete Connect platform setup in the Stripe Dashboard.',
    code: error.code,
    requestId: error.requestId,
  };
  const status = error.status || (error.type === 'StripeInvalidRequestError' ? 400 : error.type?.startsWith('Stripe') ? 502 : 500);
  const message = error.status && error.status < 500 ? error.message
    : error.type === 'StripeInvalidRequestError' ? 'Stripe rejected the request. Check the submitted details and Stripe account configuration.'
      : `Stripe operation could not be completed.${hasIdempotencyKey ? ' Retry with the same Idempotency-Key.' : ' Check the server logs and Stripe account configuration.'}`;
  return { status, error: message, code: error.code, requestId: error.requestId };
}
