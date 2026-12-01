/**
 * Development-only, additive UI fixtures. Usage: node src/scripts/seedDemoStore.js
 * Creates one isolated demo store atomically; reruns reuse it without resetting/deleting data.
 * No migrations, application changes, or Stripe/network calls. Financial records are simulated.
 * Login: demo@shopkit.example.com / DemoShopKit!2026 (or DEMO_SEED_PASSWORD on first run).
 */
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import models, { sequelize } from '../database/models/index.js';
import { subscriptionView } from '../utils/subscriptionAccess.js';

const EMAIL = 'demo@shopkit.example.com', SLUG = 'luma-demo-store';
const PASSWORD = process.env.DEMO_SEED_PASSWORD || 'DemoShopKit!2026';
const MARKER = '[SHOPKIT_UI_DEMO_V1]';
const DAY = 86400000, now = Date.now();
const date = days => new Date(now - days * DAY);
const money = cents => (cents / 100).toFixed(2);
const photo = id => `https://images.unsplash.com/${id}?auto=format&fit=crop&w=900&q=85`;
const productSpecs = [
  ['Studio Wireless Headphones',12999,'Electronics',1800,'photo-1505740420928-5e560c06d30e','Rich sound, soft ear cushions and all-day wireless listening.'],
  ['Everyday Travel Backpack',8900,'Bags & Travel',1620,'photo-1553062407-98eeb64c6a62','Water-resistant everyday carry with a padded laptop compartment.'],
  ['Essential Smart Watch',14999,'Electronics',1440,'photo-1523275335684-37898b6baf30','A polished everyday watch with activity tracking and a comfortable strap.'],
  ['Cloud Runner Sneakers',11900,'Footwear',1260,'photo-1542291026-7eec264c27ff','Lightweight everyday trainers with cushioned support.'],
  ['Insulated Steel Bottle',3499,'Lifestyle',1080,'photo-1602143407151-7111542de6e8','Reusable insulated hydration bottle for work, travel and training.'],
  ['Minimal Desk Lamp',6900,'Home & Living',900,'photo-1507473885765-e6ed057f782c','Warm adjustable lighting for a calm and productive workspace.'],
  ['Organic Cotton T-Shirt',2499,'Clothing',760,'photo-1521572163474-6864f9cf17ab','Soft organic cotton in a versatile everyday silhouette.'],
  ['Daily Skincare Set',5499,'Beauty & Care',620,'photo-1556229010-6c3f2c9ca5f8','A thoughtful daily care collection for a simple self-care routine.'],
  ['Cedar Scented Candle',2999,'Home & Living',500,'photo-1603006905003-be475563bc59','A hand-poured candle with a warm cedar-inspired fragrance.'],
  ['Premium Yoga Mat',4900,'Fitness',390,'photo-1544367567-0f2fcb009e0b','Supportive, non-slip cushioning for stretching and daily movement.'],
  ['Classic Sunglasses',5900,'Accessories',270,'photo-1511499767150-a48a237f0083','A clean classic frame for sunny days and weekend adventures.'],
  ['Leather Everyday Wallet',4499,'Accessories',150,'photo-1627123424574-724758594e93','Compact everyday organization with a timeless leather finish.'],
];
const firstNames=['Ava','Liam','Zara','Noah','Maya','Oliver','Amelia','Ethan','Sofia','Lucas','Aria','Leo','Isla','Adam','Chloe','Omar','Grace','Theo','Nora','Ryan'];
const lastNames=['Bennett','Parker','Wilson','Reed','Morgan','Brooks','Hayes','Carter','Foster','Ellis','Khan','Ahmed','Patel','Lewis','Clarke','Adams','Walker','Collins'];
const cities=[['New York','NY','10001'],['Austin','TX','78701'],['Seattle','WA','98101'],['Chicago','IL','60601'],['San Diego','CA','92101'],['Boston','MA','02108']];
const offsets=[0,400,980,1500,300,750,1250,1700,1900,1100,600,1450];

async function summary(tenant, password) {
  const { QueryTypes } = await import('sequelize');
  const counts = {};
  for(const [label,model] of Object.entries({products:models.Product,orders:models.Order,orderItems:models.OrderItem,customerAccounts:models.User,payments:models.Payment,recharges:models.WalletPayment,withdrawals:models.Withdrawal,banks:models.BankAccount,walletTransactions:models.WalletEntry,storeBlocks:models.Block})) {
    counts[label]=await model.count({where:{tenant_id:tenant.id,...(label==='customerAccounts'?{role:'customer'}:{})}});
  }
  const products=await sequelize.query(`SELECT p.name, COUNT(DISTINCT oi.order_id)::int AS orders, SUM(oi.quantity)::int AS units
    FROM products p JOIN order_items oi ON oi.product_id=p.id AND oi.tenant_id=p.tenant_id
    WHERE p.tenant_id=:tenant GROUP BY p.id,p.name,p.display_order ORDER BY p.display_order`,{replacements:{tenant:tenant.id},type:QueryTypes.SELECT});
  const [ledger]=await sequelize.query('SELECT COALESCE(SUM(amount_cents),0)::bigint AS cents FROM wallet_entries WHERE tenant_id=:tenant',{replacements:{tenant:tenant.id},type:QueryTypes.SELECT});
  const wallet=await models.StripeAccount.findOne({where:{tenant_id:tenant.id}});
  assert.equal(Number(ledger.cents),wallet.balance_cents,'Wallet must match the seeded accounting ledger');
  assert.equal(counts.orders,2000);assert.equal(counts.products,12);
  for(let i=0;i<products.length;i++)assert.equal(products[i].orders,productSpecs[i][3]);
  return {email:EMAIL,password,storeName:tenant.name,storeSlug:tenant.slug,tenantId:tenant.id,counts,
    walletBalance:money(wallet.balance_cents),currency:'usd',subscription:subscriptionView(tenant),products,
    frontend:'http://localhost:3001',rerun:'node src/scripts/seedDemoStore.js',
    note:'UI-only simulated finances and Pro access. No Stripe resources were created. Real Stripe invoice/PDF history, portal and payouts are intentionally disconnected.'};
}

try {
  if(process.env.NODE_ENV==='production')throw new Error('This UI-only seed is disabled in production. Use a development/staging database.');
  sequelize.options.logging=false;
  await sequelize.authenticate();
  const q=sequelize.getQueryInterface();
  // Fail before any writes if the existing application schema is not available. Never migrate/sync here.
  for(const table of ['customers','subscriptions','orders','payments','store_drafts','store_draft_saves','billing_checkouts','billing_webhook_deliveries'])await q.describeTable(table);
  const result=await sequelize.transaction(async transaction=>{
    await sequelize.query("SELECT pg_advisory_xact_lock(hashtext('shopkit-ui-demo-seed-v1'))",{transaction});
    const existing=await models.User.findOne({where:{email:EMAIL},transaction});
    const existingTenant=await models.Tenant.findOne({where:{slug:SLUG},transaction});
    if(existing||existingTenant){
      if(!existing||!existingTenant||existing.tenant_id!==existingTenant.id||existingTenant.owner_id!==existing.id
        || !existingTenant.stripe_subscription_id?.startsWith('demo_only_subscription_'))throw new Error('Demo email/slug is already used by another account. Nothing was changed.');
      return {tenant:existingTenant,reused:true};
    }
    const passwordHash=await bcrypt.hash(PASSWORD,12),tenantId=randomUUID(),ownerId=randomUUID(),subscriptionId=randomUUID();
    const simulatedSubscription='demo_only_subscription_'+tenantId.replaceAll('-','');
    const tenant=await models.Tenant.create({id:tenantId,name:'Luma Lifestyle Demo',slug:SLUG,
      logo_url:photo(productSpecs[0][4]),primary_color:'#7C3AED',secondary_color:'#14B8A6',business_type:'Lifestyle retail',
      whatsapp_number:'+12025550123',contact_email:EMAIL,address:'125 Demo Market Street, New York, NY 10001, United States',
      subscription_plan:'pro',subscription_status:'active',stripe_customer_id:null,stripe_subscription_id:simulatedSubscription,
      stripe_price_id:'demo_only_price_pro',billing_invoice_id:'demo_only_invoice_pro',
      billing_verified_at:date(5),billing_paid_through:new Date(now+365*DAY),current_period_end:new Date(now+365*DAY),
      trial_ends_at:null,cancel_at_period_end:false,billing_paused:false,createdAt:date(200),updatedAt:date(0)}, {transaction});
    await models.User.create({id:ownerId,tenant_id:tenantId,email:EMAIL,password_hash:passwordHash,name:'Alex Morgan',
      role:'store_owner',whatsapp_number:'+12025550123',is_verified:true,avatar_url:photo(productSpecs[0][4]),createdAt:date(200),updatedAt:date(0)}, {transaction});
    await tenant.update({owner_id:ownerId},{transaction});
    // A legacy local subscription row makes existing local financial foreign keys complete; not a Stripe subscription.
    await q.bulkInsert('subscriptions',[{id:subscriptionId,tenant_id:tenantId,plan:'pro',amount:'29.00',status:'active',
      current_period_start:date(5),current_period_end:new Date(now+365*DAY),next_billing_date:new Date(now+25*DAY),
      payment_method_token:'demo_only_payment_method',payment_method_last4:'4242',created_at:date(180),updated_at:date(0)}],{transaction});
    const products=productSpecs.map((p,i)=>({id:randomUUID(),tenant_id:tenantId,name:p[0],price:money(p[1]),category:p[2],
      image_urls:[photo(p[4])],description:p[5]+' '+MARKER+' Fictional product for frontend design testing.',
      stock:i===11?0:120+i*85,is_available:i!==11,display_order:i,createdAt:date(190-i*4),updatedAt:date(i%8)}));
    await models.Product.bulkCreate(products,{transaction,validate:true});
    const customers=Array.from({length:180},(_,i)=>{const city=cities[i%cities.length];return{id:randomUUID(),tenant_id:tenantId,
      name:firstNames[i%firstNames.length]+' '+lastNames[Math.floor(i/firstNames.length)%lastNames.length],
      phone:'+1'+(i<100?'202':'212')+'555'+String(100+i%100).padStart(4,'0'),email:`customer${String(i+1).padStart(3,'0')}@luma.example.com`,
      default_address:`${100+i} Demo Avenue, ${city[0]}, ${city[1]} ${city[2]}`,total_orders:0,total_spent:'0.00',created_at:date(190-i%120),updated_at:date(0)}});
    const orders=[],items=[],payments=[],ledger=[],spent=new Array(180).fill(0),statusCounts={},productCounts=new Array(12).fill(0);
    const entry=(key,cents,kind,reference,at)=>ledger.push({id:randomUUID(),tenant_id:tenantId,entry_key:`demo:${tenantId}:${key}`,amount_cents:cents,kind,reference_id:reference,createdAt:at,updatedAt:at});
    for(let i=0;i<2000;i++){
      const customerIndex=i>=1940?120+i-1940:(i*53)%120,customer=customers[customerIndex];customer.total_orders++;
      const ageBucket=(i*139)%2000,days=ageBucket<1500?Math.floor(ageBucket/50):30+Math.floor((ageBucket-1500)*150/500);
      const at=new Date(now-days*DAY-((i*47)%1000+10)*60000),updated=new Date(Math.min(now-1000,at.getTime()+2*3600000));
      const orderId=randomUUID(),bucket=(i*17)%100;
      const status=days>14?(bucket<93?'delivered':'cancelled'):bucket<45?'delivered':bucket<58?'pending':bucket<71?'confirmed':bucket<83?'preparing':bucket<94?'out_for_delivery':'cancelled';
      const method=i%10<7?'card':'cod',delivery=['local_delivery','courier','pickup'][i%3];let subtotal=0,lineCount=0;
      for(let j=0;j<products.length;j++)if((i*37+offsets[j])%2000<productSpecs[j][3]){
        const quantity=1+(i+j)%3,line=productSpecs[j][1]*quantity;subtotal+=line;productCounts[j]++;lineCount++;
        items.push({id:randomUUID(),tenant_id:tenantId,order_id:orderId,product_id:products[j].id,product_name:products[j].name,
          product_price:products[j].price,quantity,subtotal:money(line),createdAt:at});
      }
      assert.ok(lineCount>0,'Every order must have items');
      const fee=delivery==='pickup'?0:delivery==='courier'?695:395,total=subtotal+fee;
      let paymentStatus=method==='cod'?(status==='delivered'?'paid':status==='cancelled'?'failed':'pending')
        :status==='cancelled'?(i%3===0?'refunded':'failed'):status==='pending'?(i%7===0?'failed':i%3===0?'paid':'pending')
        :status==='delivered'&&i%37===0?'refunded':status==='delivered'&&i%41===0?'disputed':'paid';
      const paid=['paid','refunded','disputed'].includes(paymentStatus),refunded=paymentStatus==='refunded'?total:0,disputed=paymentStatus==='disputed'?Math.floor(total/2):0;
      orders.push({id:orderId,tenant_id:tenantId,customer_id:customer.id,order_number:`DEMO-${String(i+1).padStart(5,'0')}`,
        customer_name:customer.name,customer_phone:customer.phone,delivery_address:customer.default_address,delivery_type:delivery,
        status,subtotal:money(subtotal),delivery_fee:money(fee),total_amount:money(total),payment_method:method,payment_status:paymentStatus,
        notes:`${MARKER} Simulated ${lineCount}-item order. Do not fulfill or charge. Customer email: ${customer.email}`,
        checkout_expires_at:new Date(0),created_at:at,updated_at:updated});
      statusCounts[status]=(statusCounts[status]||0)+1;if(paymentStatus==='paid')spent[customerIndex]+=total;
      const paymentId=randomUUID();payments.push({id:paymentId,tenant_id:tenantId,order_id:orderId,type:'customer_order',amount:money(total),amount_cents:total,
        method,status:paymentStatus==='refunded'?'refunded':paid?'completed':paymentStatus==='failed'?'failed':'pending',
        transaction_id:method==='card'?'demo_only_order_payment_'+orderId:null,paid_at:paid?updated:null,currency:'usd',
        refunded_cents:refunded,disputed_cents:disputed,failure_code:paymentStatus==='failed'?'demo_card_declined':null,createdAt:at,updatedAt:updated});
      if(method==='card'&&paid){entry('sale:'+paymentId,total,'order_sale',paymentId,updated);if(refunded||disputed)entry('adjust:'+paymentId,-refunded-disputed,'order_refund_or_dispute',paymentId,updated);}
    }
    assert.deepEqual(productCounts,productSpecs.map(p=>p[3]));
    customers.forEach((c,i)=>c.total_spent=money(spent[i]));
    await q.bulkInsert('customers',customers,{transaction});
    await models.User.bulkCreate(customers.map(c=>({id:randomUUID(),tenant_id:tenantId,email:c.email,password_hash:passwordHash,name:c.name,
      role:'customer',whatsapp_number:c.phone,is_verified:true,createdAt:c.created_at,updatedAt:c.updated_at})),{transaction,validate:true});
    for(let i=0;i<orders.length;i+=250)await q.bulkInsert('orders',orders.slice(i,i+250),{transaction});
    for(let i=0;i<items.length;i+=500)await models.OrderItem.bulkCreate(items.slice(i,i+500),{transaction,validate:true});
    for(let i=0;i<payments.length;i+=250)await models.Payment.bulkCreate(payments.slice(i,i+250),{transaction,validate:true});
    const recharges=[];
    for(let i=0;i<24;i++){
      const id=randomUUID(),amount=[25000,50000,100000,175000][i%4],status=i<17?'completed':i<20?'pending':i<23?'failed':'refunded',at=date(i+0.2);
      recharges.push({id,tenant_id:tenantId,request_key:'demo-recharge-'+i,amount_cents:amount,currency:'usd',payment_method_id:'demo_only_card_4242',stripe_payment_id:'demo_only_recharge_'+id,status,refunded_cents:status==='refunded'?amount:0,disputed_cents:0,createdAt:at,updatedAt:at});
      if(['completed','refunded'].includes(status)){entry('recharge:'+id,amount,'recharge',id,at);if(status==='refunded')entry('refund:'+id,-amount,'refund_or_dispute',id,at);}
    }
    await models.WalletPayment.bulkCreate(recharges,{transaction});
    const banks=[{id:randomUUID(),tenant_id:tenantId,stripe_bank_id:'demo_only_bank_primary_'+tenantId,last4:'4242',bank_name:'Demo Bank — checking (not connected)',status:'new',active:true,createdAt:date(150),updatedAt:date(1)},
      {id:randomUUID(),tenant_id:tenantId,stripe_bank_id:'demo_only_bank_savings_'+tenantId,last4:'6789',bank_name:'Demo Bank — savings (not connected)',status:'new',active:true,createdAt:date(90),updatedAt:date(2)}];
    await models.BankAccount.bulkCreate(banks,{transaction});
    const withdrawals=[];
    for(let i=0;i<12;i++){
      const id=randomUUID(),gross=(500+i*125)*100,fee=gross*5/100,net=gross-fee,status=i<8?'completed':i<10?'processing':'failed',at=date(i*2+0.4);
      withdrawals.push({id,tenant_id:tenantId,bank_account_id:banks[i%2].id,request_key:'demo-withdrawal-'+i,amount_cents:gross,fee_cents:fee,net_cents:net,status,
        stripe_transfer_id:status==='failed'?null:'demo_only_transfer_'+id,stripe_payout_id:status==='failed'?null:'demo_only_payout_'+id,
        attempt_started_at:at,payout_attempt:status==='failed'?0:1,failure_code:status==='failed'?'balance_insufficient':null,createdAt:at,updatedAt:at});
      entry('withdraw:'+id,-gross,'withdrawal_reserved',id,at);if(status==='failed')entry('release:'+id,gross,'withdrawal_released',id,at);
    }
    await models.Withdrawal.bulkCreate(withdrawals,{transaction});
    const balance=ledger.reduce((sum,e)=>sum+e.amount_cents,0);assert.ok(balance>0&&balance<2147483647);
    // No connected Stripe account: a new real withdrawal is rejected before reserving demo funds.
    await models.StripeAccount.create({tenant_id:tenantId,balance_cents:balance,stripe_account_id:null,stripe_customer_id:null,
      charges_enabled:false,payouts_enabled:false,details_submitted:false,requirements:{demoOnly:true,message:'Simulated UI balance; not withdrawable.'},capabilities:{}},{transaction});
    for(let i=0;i<ledger.length;i+=500)await models.WalletEntry.bulkCreate(ledger.slice(i,i+500),{transaction});
    const blockSpecs=[
      ['Home page','hero','hero','Welcome hero','Thoughtful essentials. Everyday joy.','Discover beautifully useful products for modern living.','Shop the collection'],
      ['Home page','products','products','Bestseller collection','Customer favorites','Explore our bestselling headphones, watches and everyday accessories.','Browse products'],
      ['Home page','about','features','Shopping benefits','Made for your everyday','Quality materials, thoughtful design and friendly customer service.','Our promise'],
      ['Home page','testimonials','text','Customer review','Small details, big difference','“Beautiful products and such a smooth shopping experience.” — A happy demo customer','Read our story'],
      ['Home page','contact','payment','Secure payment methods','Shop with confidence','This is a demo storefront. Payment records shown in the dashboard are simulated.','Learn more'],
      ['Home page','footer','footer','Store footer','Luma Lifestyle','Everyday favorites, carefully selected. hello@luma.example.com','Contact us'],
      ['About','about','text','Our story','A little more intention','We curate practical products that bring comfort, usefulness and a little delight.','Meet the collection'],
      ['About','gallery','image','Lifestyle image','Built around real life','Objects you reach for every day, selected with care.','Explore'],
      ['About','about','columns','Our values','Quality and simplicity','Considered design. Helpful service. Products worth keeping.','Our values'],
      ['Contact','contact','text','Contact details','We would love to hear from you','hello@luma.example.com · +1 202 555 0123 · Monday–Friday, 9am–5pm','Send a message'],
      ['Contact','cta','button','Support action','Need a hand?','Our demo support team is ready to help you find your everyday favorites.','Contact support'],
      ['FAQ','about','text','Frequently asked questions','A few helpful answers','Delivery: 3–5 business days. Returns: within 30 days. This is fictional demo content.','View collection'],
    ];
    const blocks=blockSpecs.map((b,i)=>({id:randomUUID(),tenant_id:tenantId,type:b[1],position:i,
      config:{_builderPage:b[0],_builderType:b[2],_builderName:b[3],title:b[4],body:b[5],buttonLabel:b[6],imageUrl:products[i%12].image_urls[0],productIds:products.map(p=>p.id),demoOnly:true},
      styles:{width:i%4===2?'half':'full',layout:i%3===0?'grid':'stack',widthPercent:i%4===2?50:100,background:['#f5f3ff','#ecfeff','#fff7ed','#f0fdf4'][i%4]},
      animation:{type:['fade','rise','float','none'][i%4],duration:600,delay:i*40},is_visible:true,createdAt:date(150),updatedAt:date(0.1)}));
    await models.Block.bulkCreate(blocks,{transaction,validate:true});
    const draftBlocks=blocks.map(({tenant_id,createdAt,updatedAt,...block})=>({...block,clientId:block.id}));
    await models.StoreDraft.create({tenant_id:tenantId,revision:1,blocks:draftBlocks,page_metadata:{pages:['Home page','About','Contact','FAQ'],activePage:'Home page',title:'Luma Lifestyle Demo',description:'Complete demo storefront for design review.'},createdAt:date(150),updatedAt:date(0.1)},{transaction});
    await models.StoreDraftSave.create({tenant_id:tenantId,request_key:'demo-initial-builder-save',fingerprint:createHash('sha256').update(MARKER).digest('hex'),saved_revision:1,id_map:Object.fromEntries(draftBlocks.map(b=>[b.clientId,b.id])),createdAt:date(0.1),updatedAt:date(0.1)},{transaction});
    const template=await models.Template.create({name:'Luma Demo Layout',slug:'luma-demo-layout-'+tenantId.slice(0,8),description:MARKER+' Private seeded layout; existing public templates unchanged.',category:'lifestyle',preview_image_url:products[0].image_urls[0],is_active:false,display_order:999,blocks:blocks.map(({id,tenant_id,createdAt,updatedAt,...b})=>b)},{transaction});
    await tenant.update({template_id:template.id},{transaction});
    const operationId=randomUUID(),invoiceId='demo_only_invoice_pro';
    await models.BillingCheckout.create({id:operationId,tenant_id:tenantId,request_key:'demo-local-pro-fixture',plan_key:'pro_monthly',stripe_price_id:'demo_only_price_pro',flow:'elements',stripe_subscription_id:simulatedSubscription,stripe_invoice_id:invoiceId,status:'active',subscription_started_at:date(180),expires_at:new Date(now+365*DAY),reconciled_at:date(5),reconcile_after:new Date(now+365*DAY),status_snapshot:{outcome:'completed',reason:'subscription_verified',terminal:true,canRetryPayment:false,demoOnly:true},createdAt:date(180),updatedAt:date(5)},{transaction});
    await tenant.update({billing_reconcile_after:new Date(now+365*DAY)},{transaction});
    await models.BillingCheckoutKey.create({tenant_id:tenantId,billing_checkout_id:operationId,request_key:'demo-pro-fixture-alias'},{transaction});
    for(let i=0;i<6;i++){
      const id=randomUUID(),at=date(i*30+5);await models.Payment.create({id,tenant_id:tenantId,subscription_id:subscriptionId,type:'subscription',amount:'29.00',amount_cents:2900,method:'card',currency:'usd',status:'completed',transaction_id:'demo_only_subscription_payment_'+id,paid_at:at,createdAt:at,updatedAt:at},{transaction});
      const eventId='demo_only_billing_event_'+id;await models.BillingEvent.create({event_id:eventId,tenant_id:tenantId,event_type:'demo.invoice.paid',createdAt:at,updatedAt:at},{transaction});
      await models.BillingWebhookDelivery.create({event_id:eventId,event_type:'demo.invoice.paid',attempts:1,last_attempt_at:at,processed_at:at,createdAt:at,updatedAt:at},{transaction});
    }
    await models.StripeEvent.bulkCreate(Array.from({length:24},(_,i)=>({event_id:'demo_only_wallet_event_'+tenantId+'_'+i,event_type:'demo.payment_intent.succeeded',createdAt:date(i),updatedAt:date(i)})),{transaction});
    assert.equal(orders.length,2000);assert.equal(items.length,10790);
    return {tenant,reused:false,statusCounts};
  });
  const owner=await models.User.findOne({where:{email:EMAIL}});
  const report=await summary(await models.Tenant.findByPk(result.tenant.id),await bcrypt.compare(PASSWORD,owner.password_hash)?PASSWORD:null);
  report.reusedExistingDemo=result.reused;report.orderStatusCounts=result.statusCounts;
  await writeFile('/tmp/shopkit-demo-store-seed.json',JSON.stringify(report,null,2),{mode:0o600});
  console.log(JSON.stringify(report,null,2));
} catch(error) { console.error('Demo seeding failed:',error.message);process.exitCode=1; }
finally { await sequelize.close(); }
