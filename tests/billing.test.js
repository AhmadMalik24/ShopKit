import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
const url = process.env.BILLING_TEST_DATABASE_URL;
test('Elements subscription billing, hosted reconciliation and enforced access', { skip: !url }, async t => {
  if (new URL(url).pathname !== '/shopkit_billing_test') throw new Error('Use disposable shopkit_billing_test');
  Object.assign(process.env, { DATABASE_URL: url, NODE_ENV: 'test', JWT_ACCESS_SECRET: 'billing-test', JWT_ACCESS_TOKEN_EXPIRE: '15m',
    STRIPE_SECRET_KEY: 'sk_test_billing_mock', STRIPE_BILLING_WEBHOOK_SECRET: 'whsec_billing_test',
    STRIPE_PRICE_GROWTH_MONTHLY: 'price_growth', STRIPE_PRICE_PRO_MONTHLY: 'price_pro', FRONTEND_URL: 'http://localhost:5173',
    BILLING_TRIAL_DAYS: '14', SUPABASE_URL: 'https://billing-test.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'test' });
  const { default: models, sequelize } = await import('../src/database/models/index.js');sequelize.options.logging = false;
  const billing = await import('../src/api/services/billingService.js');
  const { subscriptionView } = await import('../src/utils/subscriptionAccess.js');
  const { createProduct } = await import('../src/api/services/productService.js');
  const { getStripe, stripeApiVersion } = await import('../src/config/stripe.js');
  const { default: webhook, processBillingEvent } = await import('../src/integrations/billing/webhook.js');
  const { processStripeEvent } = await import('../src/integrations/stripe/webhook.js');
  const { generateAccessToken } = await import('../src/utils/jwt.js');
  const stripe = getStripe(), subscriptions = new Map(), sessions = new Map(), invoices = new Map(), createKeys = new Map();
  let customerCreates = 0, subscriptionCreates = 0, server, lastCreate;
  const sequence = [], clone = value => structuredClone(value);
  stripe.prices.retrieve = async id => ({ id, active: true, type: 'recurring', currency: 'usd', unit_amount: id === 'price_growth' ? 1200 : 2900, recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' } });
  stripe.customers.create = async params => { customerCreates++;return { id: 'cus_'+params.metadata.tenant_id.replaceAll('-','') }; };
  stripe.subscriptions.list = async params => ({ data: [...subscriptions.values()].filter(s => s.customer === params.customer), has_more: false });
  stripe.subscriptions.retrieve = async id => clone(subscriptions.get(id));
  stripe.invoices.retrieve = async id => clone(invoices.get(id));
  function newSubscription(customer, metadata, price, amount) {
    const now=Math.floor(Date.now()/1000),id='sub_'+randomUUID(),invoiceId='in_'+randomUUID();
    const invoice={id:invoiceId,customer,parent:{subscription_details:{subscription:id}},status:'open',currency:'usd',amount_due:amount??(price==='price_growth'?1200:2900),amount_remaining:amount??(price==='price_growth'?1200:2900),created:now,attempt_count:0,confirmation_secret:{client_secret:'pi_'+randomUUID()+'_secret_private'}};
    const subscription={id,customer,metadata:clone(metadata),status:'incomplete',items:{data:[{price:{id:price},quantity:1,current_period_end:now+2592000}]},latest_invoice:invoice,trial_end:null,cancel_at_period_end:false};
    subscriptions.set(id,subscription);invoices.set(invoiceId,invoice);return subscription;
  }
  stripe.subscriptions.create = async(params,options)=>{
    lastCreate=clone(params);sequence.push('subscription-create');
    if(createKeys.has(options.idempotencyKey))return clone(subscriptions.get(createKeys.get(options.idempotencyKey)));
    subscriptionCreates++;const sub=newSubscription(params.customer,params.metadata,params.items[0].price);createKeys.set(options.idempotencyKey,sub.id);return clone(sub);
  };
  stripe.subscriptions.update = async()=>{throw new Error('Purchasing must not automatically change an existing plan');};
  stripe.checkout.sessions.create = async()=>{throw new Error('Purchasing must not create hosted Checkout');};
  stripe.paymentIntents.create = async()=>{throw new Error('Purchasing must not create a standalone PaymentIntent');};
  stripe.checkout.sessions.retrieve = async id => clone(sessions.get(id));
  stripe.checkout.sessions.list = async params=>({data:[...sessions.values()].filter(s=>s.customer===params.customer),has_more:false});
  stripe.checkout.sessions.expire = async id=>{sequence.push('hosted-expire');sessions.get(id).status='expired';return clone(sessions.get(id));};
  stripe.billingPortal.sessions.create = async params => ({url:'https://billing.stripe.com/'+params.customer});
  const event=(type,object)=>({id:'evt_'+randomUUID(),type,data:{object:clone(object)}});
  function paid(sub){sub.status='active';sub.latest_invoice.status='paid';sub.latest_invoice.amount_remaining=0;sub.latest_invoice.attempt_count=1;}
  try {
    await sequelize.sync({force:true});
    async function owner(slug){const tenant=await models.Tenant.create({name:slug,slug});const user=await models.User.create({tenant_id:tenant.id,name:slug,email:slug+'@example.com',role:'store_owner'});await tenant.update({owner_id:user.id});return{tenant,user};}
    async function legacy(slug,withId=true){const o=await owner(slug);await o.tenant.update({stripe_customer_id:'cus_'+randomUUID()});const attempt=await models.BillingCheckout.create({tenant_id:o.tenant.id,request_key:slug+'-key',plan_key:'pro_monthly',stripe_price_id:'price_pro',flow:'hosted',status:'open',expires_at:new Date(Date.now()+3600000)});const session={id:'cs_'+randomUUID(),customer:o.tenant.stripe_customer_id,mode:'subscription',status:'open',client_reference_id:o.tenant.id,metadata:{shopkit_action:'store_subscription',tenant_id:o.tenant.id,billing_checkout_id:attempt.id},subscription:null};sessions.set(session.id,session);if(withId)await attempt.update({stripe_session_id:session.id});return{...o,attempt,session};}
    const a=await owner('billing-a'),b=await owner('billing-b');let first,subscription;
    await t.test('catalog, pinned API and Starter trial match agreed access/prices',async()=>{
      assert.equal(stripeApiVersion,'2026-08-26.dahlia');
      assert.deepEqual((await billing.listPlans()).plans.map(p=>[p.id,p.amountCents,p.limits.products]),[['starter_trial',0,25],['growth_monthly',1200,250],['pro_monthly',2900,null]]);
      const view=await billing.getSubscription(a.tenant.id);assert.equal(view.status,'trialing');assert.equal(view.access.canManageProducts,true);assert.equal(view.access.canUseCustomDomain,false);assert.equal(view.access.canUseAnalytics,false);
      await assert.rejects(billing.createCheckout(a.tenant.id,a.user.id,'starter_trial','cannot-restart-trial'),e=>e.code==='billing_trial_already_provided');
    });
    await t.test('expired trials block workspace but retain billing, identity and wallet access',async()=>{
      await b.tenant.update({trial_ends_at:new Date(0)});await assert.rejects(createProduct(b.tenant.id,{name:'Blocked',price:1}),e=>e.code==='subscription_required');
      const {default:express}=await import('express');const {default:routes}=await import('../src/api/routes/index.js');const app=express();app.post('/api/v1/billing/webhook',express.raw({type:'application/json'}),webhook);app.use(express.json());app.use('/api',routes);server=app.listen(0,'127.0.0.1');await new Promise((r,j)=>{server.once('listening',r);server.once('error',j);});
      const base=`http://127.0.0.1:${server.address().port}/api/v1`,headers={authorization:'Bearer '+generateAccessToken({user_id:b.user.id,tenant_id:b.tenant.id,role:b.user.role})};
      for(const path of ['/products','/orders','/blocks'])assert.equal((await fetch(base+path,{headers})).status,403);
      for(const path of ['/auth/me','/tenants/me','/billing/subscription','/stripe/wallet'])assert.equal((await fetch(base+path,{headers})).status,200);
      assert.equal((await billing.getSubscription(b.tenant.id)).status,'canceled');
    });
    await t.test('concurrent product creation enforces the Starter cap atomically',async()=>{
      await models.Product.bulkCreate(Array.from({length:24},(_,i)=>({tenant_id:a.tenant.id,name:'Product '+i,price:1})));
      const results=await Promise.allSettled([createProduct(a.tenant.id,{name:'25th',price:1}),createProduct(a.tenant.id,{name:'26th',price:1})]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.find(r=>r.status==='rejected').reason.code,'plan_product_limit_reached');
    });
    await t.test('concurrent purchase/retry keys share the same invoice-backed incomplete subscription',async()=>{
      const responses=await Promise.all([billing.createCheckout(a.tenant.id,a.user.id,'pro_monthly','elements-first-key'),billing.createCheckout(a.tenant.id,a.user.id,'pro_monthly','elements-first-key')]);first=responses[0];subscription=subscriptions.get(first.subscriptionId);
      assert.equal(responses[1].subscriptionId,first.subscriptionId);assert.equal(subscriptionCreates,1);assert.equal(customerCreates,1);assert.ok(first.clientSecret);assert.equal(first.amountCents,2900);assert.equal(first.status,'incomplete');assert.equal(first.url,undefined);assert.equal(first.idempotencyReplayed,false);
      assert.equal(lastCreate.payment_behavior,'default_incomplete');assert.equal(lastCreate.payment_settings.save_default_payment_method,'on_subscription');assert.deepEqual(lastCreate.expand,['latest_invoice.confirmation_secret']);assert.equal(lastCreate.items[0].price,'price_pro');
      const otherKey=await billing.createCheckout(a.tenant.id,a.user.id,'pro_monthly','different-resume-key');assert.equal(otherKey.invoiceId,first.invoiceId);assert.equal(otherKey.clientSecret,first.clientSecret);assert.equal(subscriptionCreates,1);
      assert.equal((await models.Tenant.findByPk(a.tenant.id)).stripe_subscription_id,first.subscriptionId);assert.equal((await billing.getSubscription(a.tenant.id)).plan,'starter');assert.equal((await billing.getSubscription(a.tenant.id)).access.canUseWorkspace,true);
      await assert.rejects(billing.createCheckout(a.tenant.id,b.user.id,'pro_monthly','wrong-owner-key'),e=>e.status===403);
      for(const key of ['elements-first-key','different-resume-key'])await assert.rejects(billing.createCheckout(a.tenant.id,a.user.id,'growth_monthly',key),e=>e.code==='idempotency_key_conflict');
      await assert.rejects(billing.createCheckout(a.tenant.id,a.user.id,'growth_monthly','different-plan-key'),e=>e.code==='billing_subscription_in_progress');
    });
    await t.test('pending webhooks preserve a valid Starter trial; only paid state enables Pro',async()=>{
      await processBillingEvent(event('customer.subscription.created',subscription));let view=await billing.getSubscription(a.tenant.id);assert.equal(view.plan,'starter');assert.equal(view.access.canUseWorkspace,true);assert.equal(view.access.canUseAnalytics,false);
      paid(subscription);const e=event('invoice.paid',subscription.latest_invoice);await Promise.all([processBillingEvent(e),processBillingEvent(e),processBillingEvent(event('customer.subscription.updated',subscription))]);
      view=await billing.getSubscription(a.tenant.id);assert.equal(view.plan,'pro');assert.equal(view.access.canUseAnalytics,true);assert.equal(await models.BillingEvent.count({where:{event_id:e.id}}),1);assert.equal(await models.WalletEntry.count(),0);assert.equal(await models.Payment.count(),0);
    });
    await t.test('active subscribers must explicitly manage billing; purchase never changes plans or opens portal',async()=>{
      const portal=stripe.billingPortal.sessions.create;stripe.billingPortal.sessions.create=async()=>{throw new Error('Portal must be explicit');};
      try{for(const plan of ['growth_monthly','pro_monthly'])await assert.rejects(billing.createCheckout(a.tenant.id,a.user.id,plan,randomUUID()),e=>e.code==='subscription_already_exists');}finally{stripe.billingPortal.sessions.create=portal;}
      assert.ok((await billing.createPortal(a.tenant.id)).url);
    });
    await t.test('invoice amount due includes adjustments and missing expansion retains bindings for recovery',async()=>{
      const c=await owner('billing-adjustments'),create=stripe.subscriptions.create;
      stripe.subscriptions.create=async(params,options)=>{const sub=await create(params,options),stored=subscriptions.get(sub.id);stored.latest_invoice.amount_due=3150;stored.latest_invoice.amount_remaining=3150;stored.latest_invoice.confirmation_secret=null;return clone(stored);};
      let sub;
      try{await assert.rejects(billing.createCheckout(c.tenant.id,c.user.id,'pro_monthly','adjustment-key'),e=>e.code==='billing_payment_not_ready');const attempt=await models.BillingCheckout.findOne({where:{tenant_id:c.tenant.id}});sub=subscriptions.get(attempt.stripe_subscription_id);assert.ok(sub);assert.equal((await c.tenant.reload()).stripe_subscription_id,sub.id);sub.latest_invoice.confirmation_secret={client_secret:'pi_adjusted_secret_private'};}finally{stripe.subscriptions.create=create;}
      const resumed=await billing.createCheckout(c.tenant.id,c.user.id,'pro_monthly','adjustment-key');assert.equal(resumed.amountCents,3150);assert.equal(resumed.subscriptionId,sub.id);
      const initial=sub.latest_invoice;sub.latest_invoice={...clone(initial),id:'in_wrong',parent:{subscription_details:{subscription:'sub_wrong'}}};await assert.rejects(billing.createCheckout(c.tenant.id,c.user.id,'pro_monthly','adjustment-key'),e=>e.code==='billing_binding_mismatch');sub.latest_invoice=initial;
    });
    await t.test('zero-due invoices return no secret and still require webhook confirmation',async()=>{
      const c=await owner('billing-credit'),create=stripe.subscriptions.create;
      stripe.subscriptions.create=async(params,options)=>{const sub=await create(params,options),stored=subscriptions.get(sub.id);stored.latest_invoice.amount_due=0;paid(stored);return clone(stored);};
      let response;try{response=await billing.createCheckout(c.tenant.id,c.user.id,'growth_monthly','credit-key');}finally{stripe.subscriptions.create=create;}
      assert.equal(response.amountCents,0);assert.equal(response.clientSecret,null);assert.equal(response.requiresPayment,false);assert.equal((await billing.getSubscription(c.tenant.id)).plan,'starter');await processBillingEvent(event('invoice.paid',subscriptions.get(response.subscriptionId).latest_invoice));assert.equal((await billing.getSubscription(c.tenant.id)).plan,'growth');
    });
    await t.test('failed renewals restrict access, late failures cannot undo payment, cancellation retains the paid period',async()=>{
      subscription.status='past_due';subscription.latest_invoice={...subscription.latest_invoice,id:'in_failed',status:'open',amount_remaining:2900,attempt_count:1};invoices.set('in_failed',subscription.latest_invoice);await processBillingEvent(event('invoice.payment_failed',subscription.latest_invoice));assert.equal((await billing.getSubscription(a.tenant.id)).access.canUseWorkspace,false);
      subscription.status='unpaid';await processBillingEvent(event('customer.subscription.updated',subscription));assert.equal((await billing.getSubscription(a.tenant.id)).access.canUseWorkspace,false);paid(subscription);invoices.set('in_failed',subscription.latest_invoice);
      await processBillingEvent(event('customer.subscription.updated',{...subscription,status:'past_due'}));assert.equal((await billing.getSubscription(a.tenant.id)).access.canUseWorkspace,true);await processBillingEvent(event('invoice.payment_failed',{...subscription.latest_invoice,status:'open'}));assert.equal((await billing.getSubscription(a.tenant.id)).access.canUseWorkspace,true);
      subscription.cancel_at_period_end=true;await processBillingEvent(event('customer.subscription.updated',subscription));const view=await billing.getSubscription(a.tenant.id);assert.equal(view.cancelAtPeriodEnd,true);assert.equal(view.access.canUseWorkspace,true);assert.equal(subscriptionView(await a.tenant.reload(),new Date(view.currentPeriodEnd).getTime()+1).access.canUseWorkspace,false);
    });
    await t.test('legacy open Checkout is expired before the same operation switches to Elements',async()=>{
      const c=await legacy('billing-hosted-open');sequence.length=0;const response=await billing.createCheckout(c.tenant.id,c.user.id,'pro_monthly',c.attempt.request_key);assert.ok(response.clientSecret);assert.equal(sessions.get(c.session.id).status,'expired');assert.deepEqual(sequence.slice(0,2),['hosted-expire','subscription-create']);assert.equal(subscriptions.get(response.subscriptionId).metadata.billing_checkout_id,c.attempt.id);assert.equal((await c.attempt.reload()).flow,'elements');
    });
    await t.test('hosted completion racing expiry adopts its existing invoice without a new subscription',async()=>{
      const c=await legacy('billing-hosted-race'),expire=stripe.checkout.sessions.expire,list=stripe.subscriptions.list;const sub=newSubscription(c.tenant.stripe_customer_id,c.session.metadata,'price_pro');
      stripe.checkout.sessions.expire=async()=>{c.session.status='complete';c.session.subscription=sub.id;throw Object.assign(new Error('Already completed'),{type:'StripeInvalidRequestError'});};stripe.subscriptions.list=async()=>({data:[],has_more:false});const before=subscriptionCreates;
      try{const response=await billing.createCheckout(c.tenant.id,c.user.id,'pro_monthly',c.attempt.request_key);assert.equal(response.subscriptionId,sub.id);assert.equal(subscriptionCreates,before);}finally{stripe.checkout.sessions.expire=expire;stripe.subscriptions.list=list;}
    });
    await t.test('unknown legacy hosted attempts must be reconciled; recoverable missing session IDs are resolved',async()=>{
      const unknown=await legacy('billing-hosted-unknown',false);sessions.delete(unknown.session.id);const before=subscriptionCreates;await assert.rejects(billing.createCheckout(unknown.tenant.id,unknown.user.id,'pro_monthly',randomUUID()),e=>e.code==='billing_needs_review');assert.equal(subscriptionCreates,before);
      const found=await legacy('billing-hosted-found',false);assert.ok((await billing.createCheckout(found.tenant.id,found.user.id,'pro_monthly',found.attempt.request_key)).clientSecret);assert.equal(sessions.get(found.session.id).status,'expired');
    });
    await t.test('lost subscription creation responses reuse the same stable provider operation',async()=>{
      const c=await owner('billing-lost'),create=stripe.subscriptions.create,list=stripe.subscriptions.list;let firstCall=true;const keys=[];
      stripe.subscriptions.create=async(params,options)=>{keys.push(options.idempotencyKey);const sub=await create(params,options);if(firstCall){firstCall=false;throw Object.assign(new Error('Simulated lost response'),{type:'StripeConnectionError'});}return sub;};stripe.subscriptions.list=async()=>({data:[],has_more:false});
      try{await assert.rejects(billing.createCheckout(c.tenant.id,c.user.id,'pro_monthly','lost-response-key'),/lost response/);const before=subscriptionCreates;const recovered=await billing.createCheckout(c.tenant.id,c.user.id,'pro_monthly','lost-response-key');assert.ok(recovered.clientSecret);assert.equal(subscriptionCreates,before);assert.equal(keys[0],keys[1]);assert.equal(recovered.idempotencyReplayed,true);}finally{stripe.subscriptions.create=create;stripe.subscriptions.list=list;}
      const stale=await owner('billing-stale'),createAgain=stripe.subscriptions.create;stripe.subscriptions.create=async()=>{throw new Error('Request was lost before any known subscription');};try{await assert.rejects(billing.createCheckout(stale.tenant.id,stale.user.id,'pro_monthly','stale-key'));}finally{stripe.subscriptions.create=createAgain;}
      const row=await models.BillingCheckout.findOne({where:{tenant_id:stale.tenant.id}});await row.update({subscription_started_at:new Date(0)});await assert.rejects(billing.createCheckout(stale.tenant.id,stale.user.id,'pro_monthly','stale-key'),e=>e.code==='billing_needs_review');
    });
    await t.test('a post-Stripe SQL rollback preserves the durable operation and cannot create another subscription',async()=>{
      const c=await owner('billing-sql-recovery'),create=stripe.subscriptions.create,query=sequelize.query;let remoteCreated=false,failOnce=true;
      stripe.subscriptions.create=async(params,options)=>{
        const durable=await models.BillingCheckout.findByPk(params.metadata.billing_checkout_id);
        assert.ok(durable,'Operation must be committed before Stripe creation');
        assert.ok((await models.Tenant.findByPk(c.tenant.id)).stripe_customer_id,'Customer binding must be committed too');
        const sub=await create(params,options);remoteCreated=true;return sub;
      };
      sequelize.query=async function(sql,options){
        const sqlText=typeof sql==='string'?sql:sql?.query;
        if(remoteCreated&&failOnce&&sqlText?.startsWith('UPDATE "billing_checkouts"')&&sqlText.includes('"stripe_subscription_id"')){
          failOnce=false;const {bind,...unbound}=options;return query.call(this,'SELECT nonexistent_billing_column FROM billing_checkouts',unbound);
        }
        return query.call(this,sql,options);
      };
      try{await assert.rejects(billing.createCheckout(c.tenant.id,c.user.id,'pro_monthly','durable-operation-key'));}finally{sequelize.query=query;stripe.subscriptions.create=create;}
      assert.equal(remoteCreated,true);assert.equal(failOnce,false);
      const before=subscriptionCreates,rows=await models.BillingCheckout.findAll({where:{tenant_id:c.tenant.id}});assert.equal(rows.length,1);assert.ok(rows[0].subscription_started_at);
      const recovered=await billing.createCheckout(c.tenant.id,c.user.id,'pro_monthly','durable-operation-key');assert.ok(recovered.clientSecret);assert.equal(subscriptionCreates,before);
    });
    await t.test('HTTP purchase derives its own customer/tenant/price and never caches the client secret',async()=>{
      const base=`http://127.0.0.1:${server.address().port}/api/v1`,headers={authorization:'Bearer '+generateAccessToken({user_id:b.user.id,tenant_id:b.tenant.id,role:b.user.role}),'content-type':'application/json','idempotency-key':'http-elements-key'};
      const r=await fetch(base+'/billing/checkout-session',{method:'POST',headers,body:JSON.stringify({plan:'growth_monthly',tenant_id:a.tenant.id,priceId:'price_pro',customer:a.tenant.stripe_customer_id,success_url:'https://attacker.example'})});assert.equal(r.status,200);assert.equal(r.headers.get('cache-control'),'no-store');const data=(await r.json()).data;assert.ok(data.clientSecret);assert.equal(data.amountCents,1200);assert.equal(subscriptions.get(data.subscriptionId).metadata.tenant_id,b.tenant.id);
      assert.equal((await fetch(base+'/billing/checkout-session',{method:'POST',headers:{...headers,'idempotency-key':''},body:JSON.stringify({plan:'pro_monthly'})})).status,400);
      const customer=await models.User.create({tenant_id:a.tenant.id,name:'Buyer',email:'buyer@example.com',role:'customer'});const token=generateAccessToken({user_id:customer.id,tenant_id:customer.tenant_id,role:customer.role});
      for(const path of ['/billing/subscription','/billing/checkout-session','/billing/portal-session']){const method=path.endsWith('subscription')?'GET':'POST';assert.equal((await fetch(base+path,{method})).status,401);assert.equal((await fetch(base+path,{method,headers:{authorization:'Bearer '+token}})).status,403);}
      const me=await fetch(base+'/auth/me',{headers:{authorization:'Bearer '+token}});assert.equal((await me.json()).data.tenant.subscription,undefined);
    });
    await t.test('signature validation, deduplication, unknown prices and cross-store bindings are enforced',async()=>{
      const base=`http://127.0.0.1:${server.address().port}/api/v1`,e=event('customer.subscription.updated',subscription),body=JSON.stringify(e),signature=stripe.webhooks.generateTestHeaderString({payload:body,secret:process.env.STRIPE_BILLING_WEBHOOK_SECRET});const post=extra=>fetch(base+'/billing/webhook',{method:'POST',headers:{'content-type':'application/json',...extra},body});assert.equal((await post({})).status,400);assert.equal((await post({'stripe-signature':signature})).status,200);assert.equal((await post({'stripe-signature':signature})).status,200);
      const metadata=subscription.metadata;subscription.metadata={...metadata,tenant_id:b.tenant.id};const bad=event('customer.subscription.updated',subscription);await assert.rejects(processBillingEvent(bad),/mismatch/);assert.equal(await models.BillingEvent.count({where:{event_id:bad.id}}),0);subscription.metadata=metadata;
      subscription.items.data[0].price.id='price_unknown';await processBillingEvent(event('customer.subscription.updated',subscription));assert.equal((await billing.getSubscription(a.tenant.id)).access.canUseWorkspace,false);subscription.items.data[0].price.id='price_pro';await processStripeEvent(event('customer.subscription.updated',subscription));assert.equal((await billing.getSubscription(a.tenant.id)).access.canUseAnalytics,true);assert.equal(await models.WalletEntry.count(),0);
    });
    await t.test('replacement subscription cannot reuse ended-operation keys or inherit old paid access',async()=>{
      subscription.status='canceled';await processBillingEvent(event('customer.subscription.deleted',subscription));
      for(const key of ['elements-first-key','different-resume-key'])await assert.rejects(billing.createCheckout(a.tenant.id,a.user.id,'pro_monthly',key),e=>e.code==='billing_operation_completed');
      const next=await billing.createCheckout(a.tenant.id,a.user.id,'pro_monthly','replacement-operation-key'),replacement=subscriptions.get(next.subscriptionId);assert.equal((await billing.getSubscription(a.tenant.id)).access.canUseWorkspace,false);paid(replacement);await processBillingEvent(event('invoice.paid',replacement.latest_invoice));await processBillingEvent(event('customer.subscription.deleted',subscription));const view=await billing.getSubscription(a.tenant.id);assert.equal(view.stripeSubscriptionId,replacement.id);assert.equal(view.access.canUseAnalytics,true);
    });
    await t.test('Elements migration preserves legacy attempts and marks their original hosted flow',async()=>{
      const {default:migration}=await import('../src/database/migrations/20261116040000-elements-subscription-payments.cjs');const{default:S}=await import('sequelize');const q=sequelize.getQueryInterface(),count=await models.BillingCheckout.count(),tenants=await models.Tenant.count();await migration.down(q);await migration.up(q,S);assert.equal(await models.BillingCheckout.count(),count);assert.equal(await models.Tenant.count(),tenants);assert.equal(await models.BillingCheckout.count({where:{flow:'hosted'}}),count);assert.ok((await q.showIndex('billing_checkouts')).some(i=>i.name==='billing_checkouts_subscription_unique'&&i.unique));
    });
  }finally{if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}await sequelize.close();}
});
