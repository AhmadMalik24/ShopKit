import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {dashboardRange} from '../src/utils/dashboardRange.js';
test('dashboard ranges preserve frontend rolling ranges and year to date',()=>{
 const now=new Date('2026-11-30T12:00:00Z');
 for(const [range,start,days] of [['Week','2026-11-24',7],['month','2026-11-01',30],['Last 90 days','2026-09-02',90],['This year','2026-01-01',334]]) {
  const p=dashboardRange({range},now);assert.equal(p.startDate,start);assert.equal(p.days,days);
 }
 assert.equal(dashboardRange({month:'2024-02'},now).month,'2024-02');
});
test('time zone day boundaries and DST do not lose chart days',()=>{
 const now=new Date('2026-03-09T02:00:00Z');
 assert.equal(dashboardRange({timezone:'America/New_York',range:'week'},now).endDate,'2026-03-08');
 assert.equal(dashboardRange({timezone:'Asia/Karachi',range:'week'},now).days,7);
 for(const query of [{range:'all'},{range:['month']},{timezone:'bad-zone'},{month:'2026-13'},{month:'2026-1'},{month:['2026-11']}])assert.throws(()=>dashboardRange(query),e=>e.code==='invalid_dashboard_query');
});
// Optional read-only integration against an existing seeded tenant. No data/Stripe mutations.
test('SQL summary matches complete order calculations without exposing rows',{skip:!process.env.DASHBOARD_READ_TEST_TENANT_ID},async()=>{
 const {default:models,sequelize}=await import('../src/database/models/index.js');
 const {dashboardSummary}=await import('../src/api/services/dashboardService.js');sequelize.options.logging=false;
 try {
  const tenant=process.env.DASHBOARD_READ_TEST_TENANT_ID;
  const now=new Date('2026-11-30T12:00:00Z');
  const orders=await models.Order.findAll({where:{tenant_id:tenant},include:[{model:models.OrderItem,as:'items'}]});
  for(const range of ['week','month','90days','year']) {
   const result=await dashboardSummary(tenant,{range,timezone:'UTC',month:'2024-02'},now);
   const p=dashboardRange({range},now);const selected=orders.filter(o=>o.createdAt>=new Date(p.startDate+'T00:00:00Z')&&o.createdAt<=now);
   const paid=selected.filter(o=>o.payment_status==='paid');
   const cents=rows=>rows.reduce((n,o)=>n+Math.round(Number(o.total_amount)*100),0);
   assert.equal(result.totalOrders,selected.length);assert.equal(Math.round(result.totalRevenue*100),cents(paid));
   assert.equal(result.customers,new Set(selected.map(o=>o.customer_phone||o.customer_name)).size);
   assert.equal(result.ordersBreakdown.reduce((n,s)=>n+s.count,0),selected.length);
   assert.equal(result.calendar.days.length,29);assert.equal(result.revenueChart.length,p.days);
   assert.equal(Math.round(result.revenueChart.reduce((sum,d)=>sum+d.revenue,0)*100),cents(paid));
   const productSales=new Map();for(const o of paid)for(const item of o.items)productSales.set(item.product_name,(productSales.get(item.product_name)||0)+Math.round(Number(item.subtotal)*100));
   const ranking=[...productSales].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).slice(0,4);
   assert.deepEqual(result.topProducts.map(p=>[p.name,Math.round(p.revenue*100)]),ranking);
   const customers=new Map();for(const o of selected){const key=o.customer_phone||o.customer_name;const c=customers.get(key)||{orders:0,cents:0};c.orders++;if(o.payment_status==='paid')c.cents+=Math.round(Number(o.total_amount)*100);customers.set(key,c);}
   assert.equal(result.returningCustomers,[...customers.values()].filter(c=>c.orders>1).length);
   assert.deepEqual(result.topCustomers.map(c=>Math.round(c.revenue*100)),[...customers.values()].sort((a,b)=>b.cents-a.cents).slice(0,4).map(c=>c.cents));
   for(const bucket of result.revenueChart){const daily=paid.filter(o=>o.createdAt.toISOString().slice(0,10)===bucket.date);assert.equal(Math.round(bucket.revenue*100),cents(daily));}
   for(const day of result.calendar.days){const daily=orders.filter(o=>o.createdAt<=now&&o.createdAt.toISOString().slice(0,10)===day.date);assert.equal(day.orders,daily.length);assert.equal(Math.round(day.paidRevenue*100),cents(daily.filter(o=>o.payment_status==='paid')));}
   assert.ok(!JSON.stringify(result).includes('customer_phone'));assert.equal(result.orders,undefined);
  }
  const empty=await dashboardSummary(randomUUID(),{},now);assert.equal(empty.totalRevenue,0);assert.equal(empty.totalOrders,0);assert.deepEqual(empty.topCustomers,[]);assert.deepEqual(empty.topProducts,[]);assert.equal(empty.fulfillmentRate,0);
 }finally{await sequelize.close();}
});
