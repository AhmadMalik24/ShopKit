export const billingError = (message, code, status = 409) => Object.assign(new Error(message), { code, status });
export const trialDays = () => numeric('BILLING_TRIAL_DAYS', 14, 0, 90);
// Initial policy: failed-payment access is restricted immediately.
export const graceDays = () => 0;
function numeric(name, fallback, min, max) {
  const n = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(n) || n < min || n > max) throw billingError(`${name} is invalid`, 'billing_configuration_invalid', 503);
  return n;
}
export const localTrialEnd = () => new Date(Date.now() + trialDays() * 86400000);
export function catalog() {
  const limits = { starter: numeric('BILLING_STARTER_PRODUCT_LIMIT', 25, 1, 1000000), growth: numeric('BILLING_GROWTH_PRODUCT_LIMIT', 250, 1, 1000000), pro: null };
  const plans = [
    { id: 'starter_trial', plan: 'starter', name: 'Starter trial', interval: null, amountCents: 0, priceId: null },
    { id: 'growth_monthly', plan: 'growth', name: 'Growth', interval: 'month', amountCents: 1200, priceId: process.env.STRIPE_PRICE_GROWTH_MONTHLY?.trim() || null },
    { id: 'pro_monthly', plan: 'pro', name: 'Pro', interval: 'month', amountCents: 2900, priceId: process.env.STRIPE_PRICE_PRO_MONTHLY?.trim() || null },
  ].map(p => ({ ...p, currency: 'usd', limits: { products: limits[p.plan] }, features: { analytics: p.plan === 'pro', customDomain: p.plan !== 'starter' } }));
  const ids = plans.map(p => p.priceId).filter(Boolean);
  if (new Set(ids).size !== ids.length || ids.some(id => !/^price_[a-zA-Z0-9]+$/.test(id))) throw billingError('Use distinct valid Stripe Price IDs for each billing plan', 'billing_configuration_invalid', 503);
  return plans;
}
export function configuredPlan(id) {
  const plan = catalog().find(p => p.id === id);
  if (!plan) throw billingError('Unknown billing plan', 'billing_plan_invalid', 400);
  if (plan.id === 'starter_trial') throw billingError('Starter trial begins at registration and cannot be restarted through Checkout', 'billing_trial_already_provided', 400);
  if (!plan.priceId) throw billingError('This plan is not configured yet', 'billing_plan_unavailable', 503);
  return plan;
}
export function planForPrice(id) { return id && catalog().find(p => p.priceId === id) || null; }
export function billingUrls() {
  const origin = process.env.FRONTEND_URL?.trim();
  function safe(value) {
    try {
      const u = new URL(value);
      if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password || (process.env.NODE_ENV === 'production' && u.protocol !== 'https:')) throw new Error();
      return u.toString();
    } catch { throw billingError('Configure valid billing return URLs or FRONTEND_URL', 'billing_configuration_invalid', 503); }
  }
  const base = origin ? new URL('/dashboard/billing', safe(origin)).toString() : undefined;
  return {
    success: safe(process.env.BILLING_SUCCESS_URL || (base && `${base}?checkout=success&session_id={CHECKOUT_SESSION_ID}`)),
    cancel: safe(process.env.BILLING_CANCEL_URL || (base && `${base}?checkout=cancelled`)),
    portal: safe(process.env.BILLING_RETURN_URL || base),
  };
}
