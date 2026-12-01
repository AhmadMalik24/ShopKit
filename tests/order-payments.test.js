import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
const databaseUrl = process.env.ORDER_PAYMENT_TEST_DATABASE_URL;
test('storefront card payments credit only verified store earnings', { skip: !databaseUrl }, async t => {
  if (new URL(databaseUrl).pathname !== '/shopkit_order_payments_test') throw new Error('Use disposable shopkit_order_payments_test');
  Object.assign(process.env, { DATABASE_URL: databaseUrl, NODE_ENV: 'test', JWT_ACCESS_SECRET: 'order-payment-test', JWT_ACCESS_TOKEN_EXPIRE: '15m', STRIPE_SECRET_KEY: 'sk_test_order_mock', SUPABASE_URL: 'https://order-test.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'test' });
  const { default: models, sequelize } = await import('../src/database/models/index.js');
  const { createOrder, updateOrderStatus } = await import('../src/api/services/orderService.js');
  const { payOrder, orderPaymentStatus, listOrderPayments, getOrderPayment } = await import('../src/api/services/orderPaymentService.js');
  const { processStripeEvent } = await import('../src/integrations/stripe/webhook.js');
  const { getStripe } = await import('../src/config/stripe.js');
  const { verifyToken } = await import('../src/utils/jwt.js');
  const { checkoutExpiresAt } = await import('../src/utils/checkoutToken.js');
  sequelize.options.logging = false;
  let server;
  try {
    await sequelize.sync({ force: true });
    const tenant = await models.Tenant.create({ name: 'Card store', slug: 'card-store' });
    const other = await models.Tenant.create({ name: 'Other', slug: 'other-store' });
    const product = await models.Product.create({ tenant_id: tenant.id, name: 'Sale product', price: '5.00' });
    const cart = { customer_name: 'Buyer', customer_phone: '+12025550123', delivery_type: 'pickup', payment_method: 'card', items: [{ product_id: product.id, quantity: 2 }] };
    const stripe = getStripe();
    const intents = new Map();let creates = 0, confirms = 0;
    stripe.paymentIntents.create = async params => { creates++;const id = 'pi_'+crypto.randomUUID().replaceAll('-','');const intent = { ...params, id, status: 'requires_payment_method', amount_received: 0, client_secret: id+'_secret_mock' };intents.set(id,intent);return intent; };
    stripe.paymentIntents.retrieve = async id => structuredClone(intents.get(id));
    stripe.paymentIntents.confirm = async (id,params) => { confirms++;const intent=intents.get(id);intent.status='succeeded';intent.amount_received=intent.amount;return structuredClone(intent); };
    stripe.paymentIntents.cancel = async id => { const intent=intents.get(id);intent.status='canceled';return intent; };
    const fresh = async () => createOrder(tenant.id, cart, crypto.randomUUID());
    const event = intent => ({ id:'evt_'+crypto.randomUUID(),type:'payment_intent.succeeded',data:{object:structuredClone(intent)} });
    let checkout, paid, intent;
    await t.test('card order creation is idempotent, token-scoped and initially unpaid', async () => {
      const key=crypto.randomUUID();checkout=await createOrder(tenant.id,cart,key);
      const replay=await createOrder(tenant.id,cart,key);
      assert.equal(checkout.order.id,replay.order.id);
      assert.equal(checkout.checkout.token,replay.checkout.token);
      assert.equal(replay.idempotencyReplayed,true);
      assert.equal(checkout.order.payment_status,'pending');
      assert.equal(await models.Payment.count(),1);
      await assert.rejects(createOrder(tenant.id,{...cart,customer_name:'Different'},key),e=>e.code==='idempotency_key_conflict');
      const claims=verifyToken(checkout.checkout.token,process.env.JWT_ACCESS_SECRET);assert.equal(claims.type,'checkout');
      await assert.rejects(orderPaymentStatus(tenant.id,checkout.order.id,'bad'),e=>e.status===403);
      await assert.rejects(orderPaymentStatus(other.id,checkout.order.id,checkout.checkout.token),e=>e.status===403);
      const unrelated=await fresh();await assert.rejects(orderPaymentStatus(tenant.id,unrelated.order.id,checkout.checkout.token),e=>e.status===403);
    });
    await t.test('Stripe API success does not credit earnings; different keys still share one intent', async () => {
      const key=crypto.randomUUID();paid=await payOrder(tenant.id,checkout.order.id,checkout.checkout.token,{paymentMethodId:'pm_card_visa'},key);
      intent=intents.get(paid.paymentIntentId);
      assert.equal(paid.stripeStatus,'succeeded');
      assert.equal((await models.StripeAccount.findOne({where:{tenant_id:tenant.id}})).balance_cents,0);
      assert.equal((await models.Order.findByPk(checkout.order.id)).payment_status,'pending');
      assert.equal(creates,1);assert.equal(confirms,1);
      await payOrder(tenant.id,checkout.order.id,checkout.checkout.token,{paymentMethodId:'pm_card_visa'},crypto.randomUUID());
      assert.equal(creates,1);assert.equal(confirms,1);
      await assert.rejects(payOrder(tenant.id,checkout.order.id,checkout.checkout.token,{paymentMethodId:'pm_other'},key),e=>e.code==='idempotency_key_conflict');
      await assert.rejects(updateOrderStatus(tenant.id,checkout.order.id,'confirmed'),/confirmed by Stripe/);
    });
    await t.test('signed-event processing credits one sale, marks paid, and deduplicates concurrent events', async () => {
      const success=event(intent);
      await Promise.all([processStripeEvent(success),processStripeEvent(success),processStripeEvent(event(intent))]);
      const wallet=await models.StripeAccount.findOne({where:{tenant_id:tenant.id}});
      assert.equal(wallet.balance_cents,1000);
      assert.equal(await models.WalletEntry.count({where:{kind:'order_sale'}}),1);
      assert.equal((await models.Order.findByPk(checkout.order.id)).payment_status,'paid');
      assert.equal((await models.Payment.findByPk(paid.paymentId)).status,'completed');
      assert.equal((await orderPaymentStatus(tenant.id,checkout.order.id,checkout.checkout.token)).paymentStatus,'paid');
      await assert.rejects(processStripeEvent({...event(intent),data:{object:{...intent,amount:100}}}));
      await assert.rejects(processStripeEvent({...event(intent),account:'acct_connected'}));
      await processStripeEvent({ ...event(intent),type:'payment_intent.payment_failed' });
      assert.equal((await models.Order.findByPk(checkout.order.id)).payment_status,'paid');
      assert.equal((await listOrderPayments(tenant.id)).find(p=>p.id===paid.paymentId).order.id,checkout.order.id);
      await assert.rejects(getOrderPayment(other.id,checkout.order.id),e=>e.status===404);
      await updateOrderStatus(tenant.id,checkout.order.id,'confirmed');
      await assert.rejects(updateOrderStatus(tenant.id,checkout.order.id,'cancelled'),/Refund/);
    });
    await t.test('refunds and disputes reverse earnings without duplicate sale credit', async () => {
      stripe.charges.retrieve=async()=>({id:'ch_order',payment_intent:intent.id,amount_refunded:200});
      const refund={id:'evt_refund_order',type:'charge.refunded',data:{object:{id:'ch_order',payment_intent:intent.id}}};
      await processStripeEvent(refund);await processStripeEvent(refund);
      assert.equal((await models.StripeAccount.findOne({where:{tenant_id:tenant.id}})).balance_cents,800);
      stripe.disputes.retrieve=async()=>({amount:800,status:'needs_response'});
      await processStripeEvent({id:'evt_dispute_order',type:'charge.dispute.created',data:{object:{id:'dp_order',charge:'ch_order'}}});
      assert.equal((await models.StripeAccount.findOne({where:{tenant_id:tenant.id}})).balance_cents,0);
      assert.equal((await models.Order.findByPk(checkout.order.id)).payment_status,'disputed');
      stripe.disputes.retrieve=async()=>({amount:800,status:'won'});
      await processStripeEvent({id:'evt_dispute_won',type:'charge.dispute.closed',data:{object:{id:'dp_order',charge:'ch_order'}}});
      assert.equal((await models.StripeAccount.findOne({where:{tenant_id:tenant.id}})).balance_cents,800);
      stripe.charges.retrieve=async()=>({id:'ch_order',payment_intent:intent.id,amount_refunded:1000});
      await processStripeEvent({id:'evt_full_refund',type:'charge.refunded',data:{object:{id:'ch_order',payment_intent:intent.id}}});
      await processStripeEvent(event(intent));
      assert.equal((await models.StripeAccount.findOne({where:{tenant_id:tenant.id}})).balance_cents,0);
      assert.equal((await models.Order.findByPk(checkout.order.id)).payment_status,'refunded');
      await updateOrderStatus(tenant.id,checkout.order.id,'cancelled');
    });
    await t.test('COD delivery never credits Stripe earnings and cannot use online payment', async()=>{
      const cod=await createOrder(tenant.id,{...cart,payment_method:'cod'});
      assert.equal((await orderPaymentStatus(tenant.id,cod.order.id,cod.checkout.token)).payment,null);
      await assert.rejects(payOrder(tenant.id,cod.order.id,cod.checkout.token,{paymentMethodId:'pm_card_visa'},crypto.randomUUID()),e=>e.code==='order_not_payable_online');
      for(const status of ['confirmed','preparing','out_for_delivery','delivered'])await updateOrderStatus(tenant.id,cod.order.id,status);
      assert.equal((await models.Order.findByPk(cod.order.id)).payment_status,'paid');
      assert.equal((await models.StripeAccount.findOne({where:{tenant_id:tenant.id}})).balance_cents,0);
    });
    await t.test('declines allow a new method on the same intent; cancellation closes payment',async()=>{
      const c=await fresh();const normal=stripe.paymentIntents.confirm;
      stripe.paymentIntents.confirm=async id=>{const pi=intents.get(id);pi.status='requires_payment_method';pi.last_payment_error={code:'card_declined'};return pi;};
      const declined=await payOrder(tenant.id,c.order.id,c.checkout.token,{paymentMethodId:'pm_declined'},'decline-key');
      assert.equal(declined.status,'failed');
      stripe.paymentIntents.confirm=normal;
      const retried=await payOrder(tenant.id,c.order.id,c.checkout.token,{paymentMethodId:'pm_card_visa'},'retry-card-key');
      assert.equal(retried.paymentIntentId,declined.paymentIntentId);assert.equal(retried.status,'pending');
      await assert.rejects(updateOrderStatus(tenant.id,c.order.id,'cancelled'),/received this payment/);
      const abandoned=await fresh();await updateOrderStatus(tenant.id,abandoned.order.id,'cancelled');
      await assert.rejects(payOrder(tenant.id,abandoned.order.id,abandoned.checkout.token,{paymentMethodId:'pm_card_visa'},'cancelled-key'),e=>e.code==='order_cancelled');
      const record=await models.Order.unscoped().findByPk(c.order.id);await record.update({checkout_expires_at:new Date(0)});
      await assert.rejects(orderPaymentStatus(tenant.id,c.order.id,c.checkout.token),e=>e.status===403);
    });
    await t.test('authentication stays pending and an unpaid active intent is cancelled with the order',async()=>{
      const c=await fresh();const normal=stripe.paymentIntents.confirm;
      stripe.paymentIntents.confirm=async id=>{const pi=intents.get(id);pi.status='requires_action';return structuredClone(pi);};
      try {
        const action=await payOrder(tenant.id,c.order.id,c.checkout.token,{paymentMethodId:'pm_auth'},'authentication-key');
        assert.equal(action.stripeStatus,'requires_action');assert.ok(action.clientSecret);
        assert.equal(action.paymentStatus,'pending');
        assert.equal(await models.WalletEntry.count({where:{reference_id:action.paymentId}}),0);
        await updateOrderStatus(tenant.id,c.order.id,'cancelled');
        assert.equal(intents.get(action.paymentIntentId).status,'canceled');
        await assert.rejects(payOrder(tenant.id,c.order.id,c.checkout.token,{paymentMethodId:'pm_auth'},'authentication-key'),e=>e.code==='order_cancelled');
      } finally {stripe.paymentIntents.confirm=normal;}
    });
    await t.test('a lost create response preserves attempt binding and reuses the Stripe idempotency key',async()=>{
      const c=await fresh();const normal=stripe.paymentIntents.create;let saved,first=true;const keys=[];
      stripe.paymentIntents.create=async(params,options)=>{
        keys.push(options.idempotencyKey);saved ||= await normal(params);
        if(first){first=false;throw Object.assign(new Error('Simulated connection loss'),{type:'StripeConnectionError'});}
        return structuredClone(saved);
      };
      try {
        await assert.rejects(payOrder(tenant.id,c.order.id,c.checkout.token,{paymentMethodId:'pm_card_visa'},'uncertain-key'),/connection loss/);
        const payment=await models.Payment.findOne({where:{order_id:c.order.id}});
        assert.equal(await models.OrderPaymentAttempt.count({where:{payment_id:payment.id}}),1);
        await assert.rejects(payOrder(tenant.id,c.order.id,c.checkout.token,{paymentMethodId:'pm_changed'},'uncertain-key'),e=>e.code==='idempotency_key_conflict');
        const retry=await payOrder(tenant.id,c.order.id,c.checkout.token,{paymentMethodId:'pm_card_visa'},'uncertain-key');
        assert.equal(retry.paymentIntentId,saved.id);assert.equal(keys[0],keys[1]);
        assert.equal(retry.idempotencyReplayed,true);
        assert.equal(await models.WalletEntry.count({where:{reference_id:payment.id}}),0);
      } finally {stripe.paymentIntents.create=normal;}
    });
    await t.test('public HTTP endpoints require checkout token and do not accept dashboard JWTs',async()=>{
      const {default:express}=await import('express');const {default:routes}=await import('../src/api/routes/v1/publicRoutes.js');
      const app=express();app.use(express.json());app.use('/api/v1/public',routes);server=app.listen(0,'127.0.0.1');
      await new Promise((resolve,reject)=>{server.once('listening',resolve);server.once('error',reject);});
      const base=`http://127.0.0.1:${server.address().port}/api/v1/public`;
      const created=await fetch(base+'/orders?slug=card-store',{method:'POST',headers:{'content-type':'application/json','idempotency-key':'http-create-key'},body:JSON.stringify(cart)});
      assert.equal(created.status,201);const c=(await created.json()).data;
      const denied=await fetch(base+`/orders/${c.order.id}/payment?slug=card-store`);assert.equal(denied.status,403);
      const allowed=await fetch(base+`/orders/${c.order.id}/payment?slug=card-store`,{headers:{'x-checkout-token':c.checkout.token}});assert.equal(allowed.status,200);
      const { generateAccessToken } = await import('../src/utils/jwt.js');
      const dashboardToken=generateAccessToken({id:crypto.randomUUID(),tenant_id:tenant.id});
      const dashboardDenied=await fetch(base+`/orders/${c.order.id}/payment?slug=card-store`,{headers:{'x-checkout-token':dashboardToken}});assert.equal(dashboardDenied.status,403);
      const missingKey=await fetch(base+'/orders?slug=card-store',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(cart)});assert.equal(missingKey.status,400);
    });
    await t.test('additive migration works on legacy-shaped tables and preserves orders/payments',async()=>{
      const {default:migration}=await import('../src/database/migrations/20261116020000-storefront-order-payments.cjs');
      const {default:Sequelize}=await import('sequelize');
      const before={orders:await models.Order.count(),payments:await models.Payment.count()};
      const q=sequelize.getQueryInterface();
      await migration.down(q);
      await migration.up(q,Sequelize);
      assert.equal(await models.Order.count(),before.orders);
      assert.equal(await models.Payment.count(),before.payments);
      const indexes=await q.showIndex('payments');
      assert.ok(indexes.some(index=>index.name==='payments_order_id_unique'&&index.unique));
      assert.ok(indexes.some(index=>index.name==='payments_transaction_id_unique'&&index.unique));
    });
  }finally{if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}await sequelize.close();}
});
