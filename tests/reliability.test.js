import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
const databaseUrl = process.env.RELIABILITY_TEST_DATABASE_URL;
test('billing reconciliation and atomic unpublished builder drafts', { skip: !databaseUrl }, async t => {
  if (new URL(databaseUrl).pathname !== '/shopkit_reliability_test') throw new Error('Use disposable shopkit_reliability_test');
  Object.assign(process.env, { DATABASE_URL: databaseUrl, NODE_ENV: 'test', JWT_ACCESS_SECRET: 'reliability-test', JWT_ACCESS_TOKEN_EXPIRE: '15m',
    STRIPE_SECRET_KEY: 'sk_test_reliability_fake', STRIPE_PRICE_GROWTH_MONTHLY: 'price_growth', STRIPE_PRICE_PRO_MONTHLY: 'price_pro',
    STRIPE_BILLING_WEBHOOK_SECRET: 'whsec_reliability_test', BILLING_TRIAL_DAYS: '14',
    SUPABASE_URL: 'https://reliability-test.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'test' });
  const { default: models, sequelize } = await import('../src/database/models/index.js');sequelize.options.logging = false;
  const { operationStatus } = await import('../src/api/services/billingOperationService.js');
  const { processBillingEvent } = await import('../src/integrations/billing/webhook.js');
  const { getSubscription } = await import('../src/api/services/billingService.js');
  const { getInvoice } = await import('../src/api/services/billingInvoiceService.js');
  const { saveDraft, getDraft } = await import('../src/api/services/draftService.js');
  const { getPublicBlocks } = await import('../src/api/services/publicService.js');
  const { getStripe } = await import('../src/config/stripe.js');
  const { generateAccessToken } = await import('../src/utils/jwt.js');
  const stripe = getStripe(), subs = new Map(), invoices = new Map(), intents = new Map(), sessions = new Map(), reads = [];
  let serial = 0, server;
  const clone = value => structuredClone(value), sid = prefix => prefix + randomUUID().replaceAll('-', '');
  const read = (method, id, options, value) => { reads.push({ method, id, options });if (!value) throw Object.assign(new Error('Mock resource missing'), {code:'resource_missing'});return clone(value); };
  stripe.subscriptions.retrieve = async (id, params, options) => read('subscription', id, options, subs.get(id));
  stripe.subscriptions.list = async (params, options) => read('subscriptions', params.customer, options, { data: [...subs.values()].filter(s=>s.customer===params.customer), has_more: false });
  stripe.invoices.retrieve = async (id, params, options) => read('invoice', id, options, invoices.get(id));
  stripe.paymentIntents.retrieve = async (id, params, options) => read('intent', id, options, intents.get(id));
  stripe.prices.retrieve = async (id, params, options) => read('price', id, options, {id,active:true,currency:'usd',type:'recurring',unit_amount:id==='price_pro'?2900:1200,recurring:{interval:'month',interval_count:1,usage_type:'licensed'}});
  stripe.checkout.sessions.retrieve = async (id, params, options) => read('session', id, options, sessions.get(id));
  stripe.invoicePayments.list = async (params, options) => read('invoicePayments',params.invoice,options,{data:[{invoice:params.invoice,is_default:true,payment:{type:'payment_intent',payment_intent:[...intents.values()].find(p=>p.invoice===params.invoice)?.id}}],has_more:false});
  const forbidden = async()=>{throw new Error('External Stripe mutations are forbidden in this suite');};
  for(const resource of [stripe.subscriptions,stripe.invoices,stripe.paymentIntents,stripe.checkout.sessions,stripe.customers])for(const method of ['create','update','cancel','confirm','expire','pay','finalizeInvoice'])resource[method]=forbidden;
  const event=(type,object)=>({id:sid('evt_'),type,data:{object:clone(object)}});
  async function owner(label='owner') {
    const tenant=await models.Tenant.create({name:label,slug:label+'-'+serial++});
    const user=await models.User.create({tenant_id:tenant.id,name:label,email:tenant.slug+'@example.com',role:'store_owner'});await tenant.update({owner_id:user.id});return{tenant,user};
  }
  async function billing(label='bill', options={}) {
    const o=options.owner||await owner(label),customer=o.tenant.stripe_customer_id||sid('cus_');await o.tenant.update({stripe_customer_id:customer});
    const op=await models.BillingCheckout.create({tenant_id:o.tenant.id,request_key:sid('key_'),plan_key:options.pro?'pro_monthly':'growth_monthly',stripe_price_id:options.pro?'price_pro':'price_growth',flow:'elements',status:'incomplete',expires_at:new Date(Date.now()+3600000),subscription_started_at:new Date(Date.now()+(options.offset||0))});
    const subId=sid('sub_'),invoiceId=sid('in_'),intentId=sid('pi_'),now=Math.floor(Date.now()/1000);
    const invoice={id:invoiceId,customer,parent:{subscription_details:{subscription:subId}},currency:'usd',status:'open',amount_due:1200,amount_remaining:1200,amount_paid:0,total:1200,subtotal:1200,created:now,attempt_count:0,lines:{data:[],has_more:false}};
    const intent={id:intentId,customer,currency:'usd',status:'requires_payment_method',invoice:invoiceId,client_secret:'secret_must_not_escape'};
    const sub={id:subId,customer,status:'incomplete',metadata:{shopkit_action:'store_subscription',tenant_id:o.tenant.id,billing_checkout_id:op.id},items:{data:[{price:{id:op.stripe_price_id},quantity:1,current_period_end:now+2592000}]},latest_invoice:invoice,cancel_at_period_end:false,trial_end:null};
    subs.set(subId,sub);invoices.set(invoiceId,invoice);intents.set(intentId,intent);await op.update({stripe_subscription_id:subId,stripe_invoice_id:invoiceId});
    if(options.point!==false)await o.tenant.update({stripe_subscription_id:subId});return{...o,op,sub,invoice,intent};
  }
  const success=f=>{f.sub.status='active';f.invoice.status='paid';f.invoice.amount_remaining=0;f.invoice.amount_paid=f.invoice.amount_due;f.intent.status='succeeded';};
  async function due(f){await models.Tenant.update({billing_reconcile_after:new Date(0)},{where:{id:f.tenant.id}});await models.BillingCheckout.update({reconcile_after:new Date(0)},{where:{id:f.op.id}});}
  try {
    await sequelize.sync({force:true});
    const {default:express}=await import('express');const {default:routes}=await import('../src/api/routes/index.js');const {draftJson,draftJsonError}=await import('../src/api/middleware/draftBody.js');const {default:webhook}=await import('../src/integrations/billing/webhook.js');
    const app=express();app.post('/api/v1/billing/webhook',express.raw({type:'application/json'}),webhook);app.use('/api/v1/blocks/draft',draftJson,draftJsonError);app.use(express.json());app.use('/api',routes);server=app.listen(0,'127.0.0.1');await new Promise((r,j)=>{server.once('listening',r);server.once('error',j);});
    const base=`http://127.0.0.1:${server.address().port}/api/v1`;
    async function request(o,method,path,body,key){const headers={'content-type':'application/json'};if(o)headers.authorization='Bearer '+generateAccessToken({user_id:o.user.id,tenant_id:o.tenant.id,role:o.user.role});if(key)headers['idempotency-key']=key;const r=await fetch(base+path,{method,headers,body:body?JSON.stringify(body):undefined});return{status:r.status,headers:r.headers,body:await r.json()};}
    await t.test('a missing success webhook is reconciled from Stripe invoice/subscription proof without wallet changes',async()=>{
      const f=await billing();await models.StripeAccount.create({tenant_id:f.tenant.id,balance_cents:5000});success(f);reads.length=0;
      const result=await operationStatus(f.tenant.id,f.sub.id);assert.equal(result.outcome,'completed');assert.equal(result.reason,'subscription_verified');assert.equal(result.subscription.plan,'growth');assert.equal(result.subscription.access.canUseWorkspace,true);assert.equal(result.operationId,f.op.id);assert.ok(reads.length<=8);for(const r of reads){assert.equal(r.options.maxNetworkRetries,0);assert.equal(r.options.timeout,2500);}
      assert.equal((await models.StripeAccount.findOne({where:{tenant_id:f.tenant.id}})).balance_cents,5000);assert.equal(await models.WalletEntry.count(),0);assert.equal(await models.Payment.count(),0);assert.doesNotMatch(JSON.stringify(result),/secret_must_not_escape/);
    });
    await t.test('payment processing is distinct from Stripe success awaiting invoice/backend synchronization',async()=>{
      const f=await billing();f.intent.status='processing';let result=await operationStatus(f.tenant.id,f.op.id);assert.equal(result.outcome,'pending');assert.equal(result.reason,'payment_processing');assert.equal(result.subscription.plan,'starter');assert.equal(result.subscription.access.canUseAnalytics,false);
      f.intent.status='succeeded';await due(f);result=await operationStatus(f.tenant.id,f.op.id);assert.equal(result.reason,'backend_sync_pending');assert.equal(result.synchronization,'pending');assert.equal(result.outcome,'pending');assert.equal((await getSubscription(f.tenant.id)).plan,'starter');
    });
    await t.test('failure, action required, cancellation and authoritative expiry have explicit outcomes',async()=>{
      for(const [kind,reason,terminal] of [['declined','payment_failed',false],['action','payment_requires_action',false],['canceled','subscription_canceled',true],['expired','subscription_expired',true],['intentCanceled','payment_canceled',true],['void','invoice_void',true],['past_due','subscription_payment_failed',false]]){
        const f=await billing(kind);if(kind==='declined')f.intent.last_payment_error={code:'card_declined'};if(kind==='action')f.intent.status='requires_action';if(kind==='canceled')f.sub.status='canceled';if(kind==='expired')f.sub.status='incomplete_expired';if(kind==='intentCanceled')f.intent.status='canceled';if(kind==='void')f.invoice.status='void';if(kind==='past_due')f.sub.status='past_due';const r=await operationStatus(f.tenant.id,f.op.id);assert.equal(r.reason,reason,kind);assert.equal(r.terminal,terminal,kind);assert.equal(r.outcome,kind==='action'?'pending':'unsuccessful');assert.equal(r.subscription.access.canUseAnalytics,false);
      }
    });
    await t.test('elapsed time is not failure; expired hosted Checkout must be confirmed by Stripe',async()=>{
      const f=await billing('old');await f.op.update({expires_at:new Date(0),subscription_started_at:new Date(0)});f.intent.status='processing';assert.equal((await operationStatus(f.tenant.id,f.op.id)).reason,'payment_processing');
      const o=await owner('hosted'),customer=sid('cus_');await o.tenant.update({stripe_customer_id:customer});const op=await models.BillingCheckout.create({tenant_id:o.tenant.id,request_key:sid('key_'),plan_key:'growth_monthly',stripe_price_id:'price_growth',flow:'hosted',status:'open',stripe_session_id:sid('cs_'),expires_at:new Date(0)});const session={id:op.stripe_session_id,mode:'subscription',status:'open',customer,client_reference_id:o.tenant.id,metadata:{shopkit_action:'store_subscription',tenant_id:o.tenant.id,billing_checkout_id:op.id}};sessions.set(session.id,session);assert.equal((await operationStatus(o.tenant.id,session.id)).reason,'payment_required');session.status='expired';await due({tenant:o.tenant,op});const expired=await operationStatus(o.tenant.id,op.id);assert.equal(expired.reason,'checkout_expired');assert.equal(expired.terminal,true);
      await op.update({stripe_session_id:null,status:'pending'});await due({tenant:o.tenant,op});const unresolved=await operationStatus(o.tenant.id,op.id);assert.equal(unresolved.outcome,'pending');assert.equal(unresolved.reason,'operation_unresolved');
    });
    await t.test('concurrent polls and duplicate/delayed webhooks converge idempotently',async()=>{
      const f=await billing();success(f);const e=event('invoice.paid',f.invoice);await Promise.all([operationStatus(f.tenant.id,f.op.id),processBillingEvent(e),processBillingEvent(e)]);assert.equal((await getSubscription(f.tenant.id)).status,'active');assert.equal(await models.BillingEvent.count({where:{event_id:e.id}}),1);assert.equal((await models.BillingWebhookDelivery.findByPk(e.id)).attempts,2);
      await processBillingEvent(event('customer.subscription.updated',{...f.sub,status:'past_due'}));assert.equal((await getSubscription(f.tenant.id)).status,'active');assert.equal(await models.WalletEntry.count(),0);
    });
    await t.test('old paid operations cannot replace newer access, and their owned paid invoices remain readable',async()=>{
      const old=await billing('replaced',{offset:-10000});success(old);await processBillingEvent(event('invoice.paid',old.invoice));const current=await billing('new',{owner:{tenant:old.tenant,user:old.user},pro:true,offset:10000});success(current);await processBillingEvent(event('invoice.paid',current.invoice));
      const status=await operationStatus(old.tenant.id,old.op.id);assert.equal(status.reason,'subscription_replaced');assert.equal(status.outcome,'unsuccessful');assert.equal(status.subscription.stripeSubscriptionId,current.sub.id);assert.equal(status.subscription.access.canUseAnalytics,true);await processBillingEvent(event('customer.subscription.updated',old.sub));assert.equal((await getSubscription(old.tenant.id)).stripeSubscriptionId,current.sub.id);
      assert.equal((await getInvoice(old.tenant.id,old.invoice.id)).id,old.invoice.id);
      current.sub.status='canceled';await processBillingEvent(event('customer.subscription.deleted',current.sub));await processBillingEvent(event('customer.subscription.updated',old.sub));const endedCurrent=await getSubscription(old.tenant.id);assert.equal(endedCurrent.stripeSubscriptionId,current.sub.id);assert.equal(endedCurrent.access.canUseWorkspace,false);
    });
    await t.test('a new pending operation never downgrades a valid existing paid subscription',async()=>{
      const paid=await billing('paid',{offset:-10000});success(paid);await processBillingEvent(event('invoice.paid',paid.invoice));const other=await billing('pending',{owner:{tenant:paid.tenant,user:paid.user},pro:true,point:false,offset:10000});await processBillingEvent(event('customer.subscription.created',other.sub));const r=await operationStatus(paid.tenant.id,other.op.id);assert.equal(r.reason,'another_subscription_active');assert.equal(r.subscription.stripeSubscriptionId,paid.sub.id);assert.equal(r.subscription.plan,'growth');assert.equal(r.subscription.access.canUseWorkspace,true);
    });
    await t.test('durable per-operation/per-store cooldown bounds simultaneous Stripe reads',async()=>{
      const f=await billing('bounded');f.intent.status='processing';reads.length=0;const values=await Promise.all(Array.from({length:6},()=>operationStatus(f.tenant.id,f.op.id)));assert.ok(values.every(v=>v.reason==='payment_processing'));const count=reads.length;assert.ok(count>0&&count<=8);await operationStatus(f.tenant.id,f.op.id);assert.equal(reads.length,count);
      const other=await billing('other',{owner:{tenant:f.tenant,user:f.user},point:false,offset:10000});await operationStatus(f.tenant.id,other.op.id);assert.equal(reads.length,count);
    });
    await t.test('bounded invoice-payment pagination requests operator review rather than unbounded provider scans',async()=>{
      const f=await billing('many-payments'),original=stripe.invoicePayments.list;
      stripe.invoicePayments.list=async()=>({data:[],has_more:true});
      try{const result=await operationStatus(f.tenant.id,f.op.id);assert.equal(result.reason,'operation_unresolved');assert.equal(result.manualReviewRequired,true);assert.equal(result.outcome,'pending');}finally{stripe.invoicePayments.list=original;}
    });
    await t.test('provider failures back off without guessing failure or access; failed webhook retries are observable',async()=>{
      const f=await billing('unavailable'),original=stripe.subscriptions.retrieve;let calls=0;stripe.subscriptions.retrieve=async()=>{calls++;throw Object.assign(new Error('Sensitive upstream details'),{type:'StripeConnectionError',requestId:'req_fake'});};
      try{let r=await operationStatus(f.tenant.id,f.op.id);assert.equal(r.reason,'reconciliation_unavailable');assert.equal(r.outcome,'pending');assert.ok(r.pollAfterSeconds>=9);assert.equal(r.subscription.plan,'starter');await operationStatus(f.tenant.id,f.op.id);assert.equal(calls,1);await due(f);r=await operationStatus(f.tenant.id,f.op.id);assert.ok(r.pollAfterSeconds>=19);
        const e=event('customer.subscription.updated',f.sub);await assert.rejects(processBillingEvent(e));await assert.rejects(processBillingEvent(e));const delivery=await models.BillingWebhookDelivery.findByPk(e.id);assert.equal(delivery.attempts,2);assert.equal(delivery.processed_at,null);assert.equal(await models.BillingEvent.count({where:{event_id:e.id}}),0);stripe.subscriptions.retrieve=original;success(f);await processBillingEvent(e);const recovered=await delivery.reload();assert.equal(recovered.attempts,3);assert.ok(recovered.processed_at);assert.equal(recovered.error_code,null);
      }finally{stripe.subscriptions.retrieve=original;}
    });
    await t.test('status ownership is enforced before Stripe, and client payment assertions grant nothing',async()=>{
      const f=await billing('private'),other=await owner('intruder');reads.length=0;for(const id of [f.op.id,f.sub.id])assert.equal((await request(other,'GET','/billing/operations/'+id)).status,404);assert.equal(reads.length,0);assert.equal((await request(null,'GET','/billing/operations/'+f.op.id)).status,401);
      const customer=await models.User.create({tenant_id:f.tenant.id,name:'Buyer',email:sid('buyer')+'@example.com',role:'customer'});assert.equal((await request({tenant:f.tenant,user:customer},'GET','/billing/operations/'+f.op.id)).status,403);
      const result=await request(f,'GET','/billing/operations/'+f.op.id+'?paymentSucceeded=true');assert.equal(result.status,200);assert.equal(result.body.data.reason,'payment_required');assert.equal(result.body.data.subscription.plan,'starter');assert.equal(result.headers.get('cache-control'),'no-store');
    });
    await t.test('operation polling has its own rate limit and does not exhaust invoice/subscription read budget',async()=>{
      const f=await billing('poll-rate');let limited;
      for(let i=0;i<61;i++){const r=await request(f,'GET','/billing/operations/'+f.op.id);if(r.status===429){limited=r;break;}assert.equal(r.status,200);}
      assert.ok(limited);assert.ok(limited.headers.get('retry-after'));assert.equal((await request(f,'GET','/billing/subscription')).status,200);
    });
    await t.test('draft bootstrap preserves live data, flexible page/name metadata and is not published',async()=>{
      const o=await owner('draft-bootstrap'),live=await models.Block.create({tenant_id:o.tenant.id,type:'hero',config:{title:'Published',_builderPage:'Home page',_builderName:'Hero'},styles:{color:'red',font:{family:'serif',size:16}},animation:{type:'slide',duration:900},is_visible:false});const start=await getDraft(o.tenant.id);assert.equal(start.revision,0);assert.equal(start.blocks[0].id,live.id);
      const r=await saveDraft(o.tenant.id,{revision:0,blocks:[{clientId:live.id,id:live.id,config:{title:'Draft edit'},styles:{font:{size:18}}},{clientId:'new-cta',type:'cta',config:{_builderName:'Subscribe',_builderPage:'About'}}],pageMetadata:{pages:['Home page','About'],activePage:'About'}},'draft-bootstrap-key');assert.equal(r.draft.revision,1);assert.equal(r.draft.blocks[0].styles.color,'red');assert.equal(r.draft.blocks[0].styles.font.family,'serif');assert.equal(r.draft.blocks[0].styles.font.size,18);assert.equal(r.draft.blocks[0].animation.duration,900);assert.equal(r.draft.blocks[0].is_visible,false);assert.equal(r.draft.blocks[0].config._builderName,'Hero');assert.equal(r.draft.blocks[1].config._builderName,'Subscribe');assert.equal(r.draft.published,false);assert.equal((await live.reload()).config.title,'Published');assert.equal(await models.Block.count({where:{tenant_id:o.tenant.id}}),1);assert.equal((await getPublicBlocks(o.tenant.id)).length,0);
    });
    await t.test('batch replacement orders/deletes draft blocks only and returns stable client mappings',async()=>{
      const o=await owner('draft-order');const first=await saveDraft(o.tenant.id,{revision:0,blocks:[{clientId:'a',type:'hero'},{clientId:'b',type:'cta'}],pageMetadata:{theme:'night'}},'draft-order-first');const next=await saveDraft(o.tenant.id,{revision:1,blocks:[{clientId:'b',config:{title:'B'}},{clientId:'a',styles:{width:50}}]},'draft-order-next');assert.equal(next.idMap.a,first.idMap.a);assert.deepEqual(next.draft.blocks.map(b=>[b.clientId,b.position]),[['b',0],['a',1]]);assert.equal(next.draft.pageMetadata.theme,'night');
      const removed=await saveDraft(o.tenant.id,{revision:2,blocks:[{clientId:'b'}]},'draft-order-delete');assert.equal(removed.draft.blocks.length,1);const restored=await saveDraft(o.tenant.id,{revision:3,blocks:[{clientId:'a',id:first.idMap.a,type:'hero'}]},'draft-order-restore');assert.equal(restored.idMap.a,first.idMap.a);assert.equal((await saveDraft(o.tenant.id,{revision:4,blocks:[]},'draft-order-clear')).draft.blocks.length,0);
    });
    await t.test('lost-response retries are idempotent, including concurrent retries and newer saved revisions',async()=>{
      const o=await owner('draft-retry'),payload={revision:0,blocks:[{clientId:'one',type:'hero',config:{a:1,b:2}}]};const results=await Promise.all([saveDraft(o.tenant.id,payload,'draft-stable-key'),saveDraft(o.tenant.id,payload,'draft-stable-key')]);assert.equal(results.filter(r=>r.idempotencyReplayed).length,1);assert.equal(results[0].idMap.one,results[1].idMap.one);assert.equal(await models.StoreDraftSave.count({where:{tenant_id:o.tenant.id}}),1);
      await saveDraft(o.tenant.id,{revision:1,blocks:[{clientId:'one',config:{title:'newer'}}]},'draft-newer-key');const replay=await saveDraft(o.tenant.id,{...payload,blocks:[{...payload.blocks[0],config:{b:2,a:1}}]},'draft-stable-key');assert.equal(replay.savedRevision,1);assert.equal(replay.draft.revision,2);assert.equal(replay.draft.blocks[0].config.title,'newer');
      await assert.rejects(saveDraft(o.tenant.id,{...payload,blocks:[]},'draft-stable-key'),e=>e.code==='idempotency_key_conflict');assert.equal((await getDraft(o.tenant.id)).revision,2);
    });
    await t.test('concurrent distinct saves reject stale revisions without partial writes',async()=>{
      const o=await owner('draft-conflict'),body={revision:0,blocks:[{clientId:'one',type:'hero'}]};const results=await Promise.allSettled([saveDraft(o.tenant.id,body,'draft-writer-one'),saveDraft(o.tenant.id,body,'draft-writer-two')]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);const conflict=results.find(r=>r.status==='rejected').reason;assert.equal(conflict.code,'draft_revision_conflict');assert.equal(conflict.publicData.currentRevision,1);assert.equal(await models.StoreDraftSave.count({where:{tenant_id:o.tenant.id}}),1);
    });
    await t.test('foreign IDs, duplicate IDs/order, invalid types/counts/depth and payload size roll back',async()=>{
      const o=await owner('draft-invalid'),foreign=await owner('foreign-block'),block=await models.Block.create({tenant_id:foreign.tenant.id,type:'hero'});await getDraft(o.tenant.id);
      const bodies=[{revision:0,blocks:[{clientId:'foreign',id:block.id,type:'hero'}]},{revision:0,blocks:[{clientId:'dup',type:'hero'},{clientId:'dup',type:'cta'}]},{revision:0,blocks:[{clientId:'one',type:'bad'}]},{revision:0,blocks:[{clientId:'one',type:'hero',position:2}]},{revision:0,blocks:Array.from({length:201},(_,i)=>({clientId:'x'+i,type:'hero'}))}];
      for(const body of bodies)await assert.rejects(saveDraft(o.tenant.id,body,randomUUID()));let deep={};for(let i=0;i<45;i++)deep={nested:deep};await assert.rejects(saveDraft(o.tenant.id,{revision:0,blocks:[{clientId:'deep',type:'hero',config:deep}]},randomUUID()),e=>e.code==='draft_too_complex');await assert.rejects(saveDraft(o.tenant.id,{revision:0,blocks:[{clientId:'huge',type:'hero',config:{text:'x'.repeat(270000)}}]},randomUUID()),e=>e.status===413);
      assert.equal((await getDraft(o.tenant.id)).revision,0);assert.equal(await models.StoreDraftSave.count({where:{tenant_id:o.tenant.id}}),0);assert.equal((await block.reload()).tenant_id,foreign.tenant.id);
    });
    await t.test('a receipt/write failure rolls the entire draft back and permits a safe same-key retry',async()=>{
      const o=await owner('draft-rollback');await getDraft(o.tenant.id);const create=models.StoreDraftSave.create;models.StoreDraftSave.create=async()=>{throw new Error('Simulated receipt failure');};const body={revision:0,blocks:[{clientId:'one',type:'hero'}]};try{await assert.rejects(saveDraft(o.tenant.id,body,'draft-rollback-key'),/receipt failure/);}finally{models.StoreDraftSave.create=create;}assert.equal((await getDraft(o.tenant.id)).revision,0);assert.equal((await getDraft(o.tenant.id)).blocks.length,0);assert.equal((await saveDraft(o.tenant.id,body,'draft-rollback-key')).draft.revision,1);
    });
    await t.test('HTTP draft contract validates all input, reports revision/ownership errors and enforces body size',async()=>{
      const o=await owner('draft-http'),other=await owner('draft-http-other');const initial=await request(o,'GET','/blocks/draft');assert.equal(initial.status,200);const saved=await request(o,'PUT','/blocks/draft',{revision:0,blocks:[{clientId:'hero',type:'hero'}]},'draft-http-save');assert.equal(saved.status,200);assert.equal(saved.body.data.draft.revision,1);const conflict=await request(o,'PUT','/blocks/draft',{revision:0,blocks:[]},'draft-http-stale');assert.equal(conflict.status,409);assert.equal(conflict.body.code,'draft_revision_conflict');assert.equal(conflict.body.data.currentRevision,1);
      const foreign=await request(other,'PUT','/blocks/draft',{revision:0,blocks:[{clientId:'foreign',id:saved.body.data.idMap.hero,type:'hero'}]},'draft-http-foreign');assert.equal(foreign.status,403);assert.equal((await request(null,'GET','/blocks/draft')).status,401);assert.equal((await request(o,'PUT','/blocks/draft',{revision:1,blocks:[]})).status,400);
      assert.equal((await request(o,'PUT','/blocks/draft',{revision:1,blocks:[{clientId:'large',type:'hero',config:{text:'x'.repeat(270000)}}]},'draft-http-large')).status,413);assert.equal((await getDraft(o.tenant.id)).revision,1);
      // Legacy routes remain live/compatible; draft state is independent and never implicitly publishes.
      const live=await request(o,'POST','/blocks',{type:'hero',config:{title:'Legacy'} });assert.equal(live.status,201);assert.equal((await request(o,'GET','/blocks')).status,200);assert.equal((await getDraft(o.tenant.id)).revision,1);
    });
    await t.test('additive migration preserves records and initializes status/draft schema',async()=>{
      const {default:migration}=await import('../src/database/migrations/20261117000000-billing-reconciliation-and-builder-drafts.cjs');const{default:S}=await import('sequelize');const q=sequelize.getQueryInterface(),count=await models.BillingCheckout.count(),tenants=await models.Tenant.count();await migration.down(q);await migration.up(q,S);assert.equal(await models.BillingCheckout.count(),count);assert.equal(await models.Tenant.count(),tenants);assert.equal(await models.StoreDraft.count(),0);assert.ok((await q.showIndex('store_draft_saves')).some(i=>i.name==='store_draft_saves_tenant_key_unique'&&i.unique));
    });
  }finally{if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}await sequelize.close();}
});
