import { catalog, billingError } from '../config/billing.js';
const timestamp = value => value ? new Date(value).getTime() : 0;
export function subscriptionView(tenant, now = Date.now()) {
  const plan = catalog().find(p => p.plan === tenant.subscription_plan);
  const stored = ({ trial: 'trialing', cancelled: 'canceled', suspended: 'unpaid' })[tenant.subscription_status] || tenant.subscription_status;
  const trialing = stored === 'trialing' && timestamp(tenant.trial_ends_at) > now && ((tenant.subscription_plan === 'starter' && !tenant.billing_verified_at) || (!!tenant.stripe_subscription_id && !!tenant.billing_verified_at));
  const paid = stored === 'active' && !!tenant.stripe_subscription_id && !!tenant.billing_verified_at && timestamp(tenant.billing_paid_through) > now;
  const workspace = !!plan && !tenant.billing_paused && (trialing || paid);
  const status = stored === 'trialing' && !trialing ? 'canceled' : stored;
  return {
    plan: tenant.subscription_plan, status, stripeCustomerId: tenant.stripe_customer_id || null,
    stripeSubscriptionId: tenant.stripe_subscription_id || null, stripePriceId: tenant.stripe_price_id || null,
    currentPeriodEnd: tenant.current_period_end || null, trialEndsAt: tenant.trial_ends_at || null,
    cancelAtPeriodEnd: !!tenant.cancel_at_period_end, paymentFailedAt: tenant.billing_payment_failed_at || null,
    graceEndsAt: null,
    access: { canUseWorkspace: workspace, canManageProducts: workspace, canManageOrders: workspace,
      canAcceptOrders: workspace, canManageCustomers: workspace, canManageStoreSettings: workspace, canManageAccount: true, canUseAnalytics: workspace && !!plan.features.analytics,
      canUseCustomDomain: workspace && !!plan.features.customDomain },
    limits: plan?.limits || { products: 0 },
  };
}
export function assertFeature(tenant, feature) {
  const view = subscriptionView(tenant);
  if (!view.access[feature]) throw billingError('Your current subscription does not allow this action. Review billing to continue.', 'subscription_required', 403);
  return view;
}
