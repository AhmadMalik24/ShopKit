// Explicit sandbox setup: creates the agreed recurring prices and a restricted billing portal.
import 'dotenv/config';
import { readFile, writeFile } from 'node:fs/promises';
import { getStripe } from '../config/stripe.js';
import { billingUrls, catalog } from '../config/billing.js';
import { validatePrice } from '../api/services/billingService.js';
import { sequelize } from '../database/models/index.js';
try {
  if (!process.env.STRIPE_SECRET_KEY?.startsWith('sk_test_')) throw new Error('This setup script is sandbox-only. Configure production prices/portal explicitly in Stripe Dashboard.');
  const stripe = getStripe(), urls = billingUrls(), values = {}, products = [];
  for (const plan of catalog().filter(p => p.interval)) {
    let price;
    if (plan.priceId) { price = await stripe.prices.retrieve(plan.priceId);validatePrice(price, plan); }
    else {
      const productId = `shopkit_billing_${plan.plan}`;
      let product;
      try { product = await stripe.products.retrieve(productId); }
      catch (error) { if (error.code !== 'resource_missing') throw error; }
      if (!product) product = await stripe.products.create({ id: productId, name: `ShopKit ${plan.name}`, metadata: { shopkit_action: 'store_billing', plan: plan.plan } }, { idempotencyKey: productId });
      if (!product.active || product.metadata?.shopkit_action !== 'store_billing') throw new Error('Existing Stripe product conflicts with ShopKit billing setup');
      const lookup = `${productId}_monthly_${plan.amountCents}_usd_v1`;
      const existing = await stripe.prices.list({ lookup_keys: [lookup], limit: 2 });
      price = existing.data[0] || await stripe.prices.create({ product: productId, currency: 'usd', unit_amount: plan.amountCents,
        recurring: { interval: 'month' }, lookup_key: lookup, metadata: { shopkit_action: 'store_billing', plan: plan.plan } }, { idempotencyKey: lookup });
      validatePrice(price, { ...plan, priceId: price.id });
    }
    values[`STRIPE_PRICE_${plan.plan.toUpperCase()}_MONTHLY`] = price.id;
    const product = typeof price.product === 'string' ? price.product : price.product.id;
    products.push({ product, prices: [price.id] });
  }
  let portal;
  if (process.env.STRIPE_BILLING_PORTAL_CONFIGURATION) portal = await stripe.billingPortal.configurations.retrieve(process.env.STRIPE_BILLING_PORTAL_CONFIGURATION);
  else portal = await stripe.billingPortal.configurations.create({
    business_profile: { headline: 'Manage your ShopKit subscription' }, default_return_url: urls.portal,
    metadata: { shopkit_action: 'store_billing' },
    features: {
      payment_method_update: { enabled: true }, invoice_history: { enabled: true },
      subscription_cancel: { enabled: true, mode: 'at_period_end' },
      subscription_update: { enabled: true, default_allowed_updates: ['price'], proration_behavior: 'always_invoice', products },
    },
  }, { idempotencyKey: `shopkit-billing-portal-v1-${products.map(p => p.prices[0]).join('-')}` });
  if (!portal.active || portal.features?.subscription_cancel?.mode !== 'at_period_end') throw new Error('Configure an active portal with cancellation at period end');
  values.STRIPE_BILLING_PORTAL_CONFIGURATION = portal.id;
  if (process.argv.includes('--write-env')) {
    const path = new URL('../../.env', import.meta.url);let contents = await readFile(path, 'utf8');
    for (const [name, value] of Object.entries(values)) {
      const pattern = new RegExp(`^${name}=.*$`, 'm');
      contents = pattern.test(contents) ? contents.replace(pattern, `${name}=${value}`) : `${contents.trimEnd()}\n${name}=${value}\n`;
    }
    await writeFile(path, contents, { mode: 0o600 });
    console.log('Sandbox billing prices and portal configured in .env. Restart the backend.');
  } else console.log('Add these public Stripe resource IDs to .env (no secrets shown):');
  console.log(JSON.stringify(values, null, 2));
} catch (error) {
  console.error('Billing setup failed', { type: error.type || error.name, code: error.code, requestId: error.requestId, message: error.type ? 'Check Stripe setup and account configuration.' : error.message });
  process.exitCode = 1;
} finally { await sequelize.close(); }
