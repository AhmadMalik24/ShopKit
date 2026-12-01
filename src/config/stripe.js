import Stripe from 'stripe';
import 'dotenv/config';
export const stripeApiVersion = '2026-08-26.dahlia';
let client;
export function getStripe() {
  if (!process.env.STRIPE_SECRET_KEY) throw Object.assign(new Error('Stripe is not configured'), { status: 503 });
  return client ||= new Stripe(process.env.STRIPE_SECRET_KEY, { maxNetworkRetries: 2, apiVersion: stripeApiVersion });
}
export const walletCurrency = 'usd';
export const connectCountry = 'US';
