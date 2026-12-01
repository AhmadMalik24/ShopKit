# Storefront purchases, merchant wallet and withdrawals

## What changed and why

Previously, public checkout created an unpaid order, while `/stripe/wallet/recharge` funded the signed-in owner's wallet. Those were separate operations: a buyer could place an order without paying for it, and no order sale reached the merchant wallet. Selecting `card` was only a stored preference.

The backend now links every new card order to one local customer-order payment and one platform Stripe PaymentIntent. The private checkout session lets a guest buyer pay without an owner login. A verified Stripe success webhook marks the payment completed, marks the order paid, and posts one `order_sale` ledger credit for the correct merchant. The owner dashboard reads that same wallet and can use the existing bank withdrawal flow.

```mermaid
sequenceDiagram
  participant Buyer as Customer storefront
  participant API as ShopKit API
  participant Stripe
  participant DB as Orders and wallet ledger
  participant Owner as Owner dashboard
  Buyer->>API: Create order + checkout key
  API->>DB: Calculate prices, save unpaid order/payment
  API-->>Buyer: Order ID + private checkout token
  Buyer->>Stripe: Stripe.js tokenizes card
  Stripe-->>Buyer: pm_ PaymentMethod
  Buyer->>API: Pay order + token + attempt key + pm_
  API->>Stripe: Create/reuse intent, confirm amount from order
  API-->>Buyer: Pending local status; clientSecret if authentication needed
  Stripe->>API: Signed payment_intent.succeeded webhook
  API->>DB: Atomically mark paid + credit merchant once
  Buyer->>API: Poll private payment status
  API-->>Buyer: paid
  Owner->>API: Read sales, wallet, ledger
  Owner->>API: Withdraw to linked bank
  API->>Stripe: Transfer to Connect account + bank payout
  Stripe->>API: Signed payout.paid
  API->>DB: Mark withdrawal completed
```

The card charge belongs to the **ShopKit platform Stripe account**. The wallet is ShopKit's accounting of what each merchant is owed. Money moves to the merchant's connected Stripe account when the withdrawal transfer runs, then goes to their linked bank through the payout. View the customer PaymentIntent in the platform sandbox dashboard and the payout in the connected account. The wallet is not Stripe's available balance: settlement delays can still prevent an immediate withdrawal.

## Postman: test a buyer purchase

Use Stripe sandbox/test keys. Keep `STRIPE_SECRET_KEY` and webhook signing secrets on the backend. Start the API and CLI listener:

```bash
npm run dev
npm run stripe:listen
```

Configure the current listener's signing secret in `.env` and restart the API when that secret changes. The listener forwards both platform and Connect events to `/api/v1/stripe/webhook`.

Set Postman variables:

| Variable | Value |
| --- | --- |
| `baseUrl` | `http://localhost:3000/api/v1` |
| `storeSlug` | Your store slug |
| `productId` | An available product UUID from that store |
| `accessToken` | Owner JWT from login, for dashboard calls only |
| `orderId` | Save from step 2 |
| `checkoutToken` | Save from step 2; private |
| `checkoutKey` | Generate one UUID before creating this checkout |
| `paymentAttemptKey` | Generate another UUID before this payment attempt |

Do not regenerate keys every time Postman sends a request. Retain them when retrying the same operation after a timeout.

### 1. Read the storefront products

```http
GET {{baseUrl}}/public/products?slug={{storeSlug}}
```

No Authorization header is required. Choose an available product. Card checkout uses USD, with a total between $0.50 and $99,999.00.

### 2. Create a card order

```http
POST {{baseUrl}}/public/orders?slug={{storeSlug}}
Content-Type: application/json
Idempotency-Key: {{checkoutKey}}
```

Body → raw → JSON:

```json
{
  "customer_name": "Test Buyer",
  "customer_phone": "+12025550123",
  "delivery_type": "pickup",
  "payment_method": "card",
  "notes": "Sandbox purchase; do not fulfill",
  "items": [
    { "product_id": "{{productId}}", "quantity": 1 }
  ]
}
```

For delivery use `local_delivery` or `courier` and add `delivery_address` with at least five characters. Prices, totals, tenant and payment status come from the backend. Delivery fees are currently zero; inventory quantities are not reserved.

HTTP 201 includes:

```json
{
  "success": true,
  "data": {
    "order": {
      "id": "ORDER_UUID",
      "order_number": "SK-ORDER_UUID",
      "total_amount": "10.00",
      "status": "pending",
      "payment_method": "card",
      "payment_status": "pending"
    },
    "items": [],
    "idempotencyReplayed": false,
    "checkout": {
      "token": "PRIVATE_CHECKOUT_TOKEN",
      "expiresAt": "2026-11-17T12:00:00.000Z",
      "paymentRequired": true,
      "currency": "usd"
    }
  },
  "error": null
}
```

The example abbreviates order/items fields; actual items contain product snapshots. Save the order ID and token. Postman Post-response script:

```js
const response = pm.response.json();
if (pm.response.code === 201 && response.success) {
  pm.environment.set('orderId', response.data.order.id);
  pm.environment.set('checkoutToken', response.data.checkout.token);
}
```

The checkout token lasts 23 hours and only grants access to this store/order. Keep it in the `X-Checkout-Token` header; never use a query parameter, logs, analytics or a public URL. An owner access JWT cannot substitute for it. Creation replay with the original key/body returns the same order/token until expiry; changed details return 409. After an uncertain expired checkout, check the dashboard before deliberately starting another purchase.

### 3. Pay the order using a pm_ identifier

```http
POST {{baseUrl}}/public/orders/{{orderId}}/payment?slug={{storeSlug}}
Content-Type: application/json
X-Checkout-Token: {{checkoutToken}}
Idempotency-Key: {{paymentAttemptKey}}
```

```json
{
  "paymentMethodId": "pm_card_visa"
}
```

`pm_card_visa` is a sandbox fixture. `pm_card_bypassPending` can be used in this sandbox test when you need immediately available Stripe funds to exercise withdrawals. The actual frontend creates a real `pm_...` through Stripe.js/Elements using the platform publishable key; it sends the ID to ShopKit, never raw card details. There is no amount field in this request.

An immediate Stripe success response can still look like:

```json
{
  "success": true,
  "data": {
    "orderId": "ORDER_UUID",
    "paymentId": "PAYMENT_UUID",
    "paymentIntentId": "pi_...",
    "amountCents": 1000,
    "currency": "usd",
    "paymentStatus": "pending",
    "status": "pending",
    "stripeStatus": "succeeded",
    "clientSecret": null,
    "alreadyPaid": false,
    "idempotencyReplayed": false,
    "failureCode": null
  },
  "error": null
}
```

This is intentional: no balance change comes from the buyer's API response. If Stripe requires authentication, the frontend uses the returned clientSecret with Stripe.js `confirmCardPayment`, then polls step 4. Postman cannot replace the buyer's interactive 3DS authentication. A decline returns failed status/failureCode; use another method with a deliberately new attempt key on the **same order**. A retry of an uncertain operation retains the old key and body. The backend reuses one PaymentIntent per order even if another key is submitted.

### 4. Wait for verified payment status

```http
GET {{baseUrl}}/public/orders/{{orderId}}/payment?slug={{storeSlug}}
X-Checkout-Token: {{checkoutToken}}
```

```json
{
  "success": true,
  "data": {
    "orderId": "ORDER_UUID",
    "orderNumber": "SK-ORDER_UUID",
    "orderStatus": "pending",
    "paymentMethod": "card",
    "paymentStatus": "paid",
    "payment": {
      "id": "PAYMENT_UUID",
      "status": "completed",
      "amountCents": 1000,
      "currency": "usd",
      "refundedCents": 0,
      "disputedCents": 0
    }
  },
  "error": null
}
```

Show success based on `paymentStatus: "paid"`. The response deliberately excludes buyer contact information and Stripe client secrets. If it remains pending, check `payment_intent.succeeded` forwarding, its HTTP response, server logs, and the current signing secret. A payment webhook must succeed with HTTP 200; signature failures return 400 and processing failures return 500 for retry.

Do not manually POST a fabricated success event or add balance from the frontend. A failed local webhook leaves the order pending until a legitimate retry succeeds.

## Owner dashboard: see earnings and withdraw

Use `Authorization: Bearer {{accessToken}}` on all of these:

| Request | Purpose |
| --- | --- |
| `GET {{baseUrl}}/orders` | Orders and items |
| `GET {{baseUrl}}/orders/payments` | Latest 100 card sale payments, including linked order summary |
| `GET {{baseUrl}}/orders/{{orderId}}/payment` | Card payment details, Stripe `transaction_id`, refunds/disputes |
| `GET {{baseUrl}}/stripe/wallet` | Recorded USD balance in integer cents |
| `GET {{baseUrl}}/stripe/transactions` | Latest 100 signed ledger entries, including `order_sale` |
| `GET {{baseUrl}}/stripe/payments` | Optional owner recharge history; separate from sales |
| `GET {{baseUrl}}/stripe/bank-accounts` | Local bank UUIDs for withdrawal |
| `GET {{baseUrl}}/stripe/withdrawals` | Latest 100 withdrawal outcomes |

The store owner must finish Connect/KYC and link a bank before withdrawing. KYC remains the existing US-default direct submission flow. Buyers do not submit the merchant's KYC. Collection can occur before payout readiness, but funds cannot be withdrawn until the account is ready.

```http
POST {{baseUrl}}/stripe/withdrawals
Authorization: Bearer {{accessToken}}
Content-Type: application/json
Idempotency-Key: A_NEW_SAVED_WITHDRAWAL_UUID
```

```json
{
  "amount": "10.00",
  "bankAccountId": "LOCAL_BANK_UUID_FROM_BANK_LIST"
}
```

Existing policy: full gross sale amount credits the wallet; the withdrawal applies the existing 5% platform fee ($10 gross reserves 1000 cents and sends 950 cents). Stripe's own processing fees affect platform liquidity; this change does not debit those fees separately from the merchant wallet. This policy must be considered when setting commercial pricing. Normal Stripe pending funds do not count as available payout funds. A definite pre-transfer insufficient-funds rejection releases the wallet reservation once. Ambiguous or post-transfer failures retain the reservation for safe retry/reconciliation. `completed` is set from the verified payout outcome, not the initial request.

## Refunds, disputes, cancellation and COD

- Refund a card payment in the platform Stripe sandbox dashboard using its PaymentIntent. There is no new ShopKit refund API in this change. Only verified refund/dispute webhook processing adjusts earnings.
- A partial refund reduces the wallet and updates `refundedCents`; the order remains paid for the remainder. A full refund sets payment/order status refunded. A late success event cannot credit the sale again or erase the refund.
- Disputes hold the affected earnings; a won dispute releases the hold. Combined refunded/disputed debits are capped at the original sale amount. These adjustments can make a wallet negative if earnings were already withdrawn.
- Card fulfillment is blocked until the webhook marks the order paid. Paid/disputed orders require refund/resolution before cancellation. Cancellation of an unpaid card order cancels its existing Stripe intent. Delivered/cancelled fulfillment states remain final.
- Use `payment_method: "cod"` for cash orders. Creation and private status work; online payment is rejected. Delivery marks paid locally, but never mints Stripe earnings from cash collected elsewhere.
- New checkout accepts only card/cod. JazzCash/Easypaisa database labels remain for historical data; these providers are not integrated here.

## Accounting and retry guarantees

The webhook verifies the signature/raw body, platform context, tenant, order/payment IDs, amount, currency and received amount. Wallet row locking serializes webhook accounting, payment operations and withdrawals for a merchant. Event IDs and unique sale ledger keys make duplicated/reordered success events safe. Refund/dispute events can establish the original sale once if they arrive before its success event, then post only the adjustment.

Checkout creation has a unique store/key binding and payload fingerprint. Payment attempts bind each key to one method. Stripe intent creation has a stable key per local payment; confirmation has a stable key per payment attempt. Failed/ambiguous external calls retain attempt bindings when the database transaction can commit. Checkout sessions expire before Stripe's minimum 24-hour idempotency retention to avoid blindly recreating an intent after a lost response/key expiry. No automatic checkout-session renewal is provided; unknown outcomes require reconciliation rather than an unguarded new charge.

## Rollout and verification

Migration `20261116020000-storefront-order-payments.cjs` adds checkout session columns, payment accounting fields, unique indexes, attempt storage and refunded/disputed order status labels. Applied to the development database on 2026-11-16. Deployments must run `npm run migrate` before using these routes. It preserves existing rows and refuses ambiguous duplicate payment bindings instead of deleting them. Old orders have no checkout session and cannot use the new public payment route. Old payment records are not automatically credited or inferred from historic status. Do not roll back financial schema after accepting payments without a reconciliation plan.

Optional `CHECKOUT_TOKEN_SECRET` can use a dedicated random backend secret; otherwise the configured access-token signing secret is used. Changing either active signing secret invalidates outstanding checkout tokens.

Automated tests use only explicitly named disposable PostgreSQL databases. Authorization/refresh/checkout/order-payment test setup resets those test databases' model tables; never point these variables at development or production. Example:

```bash
ORDER_PAYMENT_TEST_DATABASE_URL=postgresql://user@localhost:5432/shopkit_order_payments_test npm run test:order-payments
npm run test:cors
npm run test:docs
```

Verification on 2026-11-16: 55 test cases passed without skips across all seven suites. A real sandbox audit-store purchase of $2.00 moved the wallet from 50 to 250 cents only after the signed webhook. Same/different-key retries produced one sale entry. A $0.50 Stripe refund moved it to 200 cents. A $1.00 withdrawal produced a 95-cent connected bank payout confirmed by webhook, leaving 100 cents. No primary merchant wallet was used for this test.
