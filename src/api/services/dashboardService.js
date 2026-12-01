import { QueryTypes, Transaction } from 'sequelize';
import { sequelize } from '../../database/models/index.js';
import { dashboardRange } from '../../utils/dashboardRange.js';
const statuses = ['pending','confirmed','preparing','out_for_delivery','delivered','cancelled'];
// All monetary arithmetic and ranking happen in PostgreSQL, not over loaded models.
export async function dashboardSummary(tenantId, query = {}, now = new Date()) {
  const period = dashboardRange(query, now);
  return sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ, readOnly:true }, async transaction => {
    await sequelize.query("SET LOCAL statement_timeout = '5000ms'", { transaction });
    const replacements = { tenant:tenantId, timezone:period.timezone, asOf:period.asOf,
      start:period.startDate, end:period.endDate, previous:period.previousStartDate, month:period.month+'-01' };
    const select = sql => sequelize.query(sql,{replacements,transaction,type:QueryTypes.SELECT});
    const scope = `o.tenant_id=:tenant AND o.created_at >= (CAST(:start AS date)::timestamp AT TIME ZONE :timezone) AND o.created_at <= CAST(:asOf AS timestamptz)`;
    const people = `SELECT COALESCE(NULLIF(o.customer_phone,''),o.customer_name) AS customer_key,
      (array_agg(o.customer_name ORDER BY o.created_at DESC,o.id DESC))[1] AS name,
      count(*)::int AS orders, COALESCE(sum(o.total_amount) FILTER (WHERE o.payment_status='paid'),0) AS revenue
      FROM orders o WHERE ${scope} GROUP BY COALESCE(NULLIF(o.customer_phone,''),o.customer_name)`;
    const [totals] = await select(`SELECT count(*)::int AS orders,
      COALESCE(sum(o.total_amount) FILTER (WHERE o.payment_status='paid'),0) AS revenue,
      count(*) FILTER (WHERE o.payment_status='paid')::int AS paid_orders,
      count(*) FILTER (WHERE o.status='delivered')::int AS delivered FROM orders o WHERE ${scope}`);
    const [customers] = await select(`WITH people AS (${people}) SELECT count(*)::int AS customers,
      count(*) FILTER (WHERE orders>1)::int AS returning FROM people`);
    const topCustomers = await select(`WITH people AS (${people}) SELECT name,orders,revenue FROM people ORDER BY revenue DESC,customer_key ASC LIMIT 4`);
    const topProducts = await select(`WITH ranked AS (
      SELECT i.product_name AS name, sum(i.subtotal) AS revenue, sum(i.quantity)::int AS units
      FROM order_items i JOIN orders o ON o.id=i.order_id AND o.tenant_id=i.tenant_id
      WHERE ${scope} AND i.tenant_id=:tenant AND o.payment_status='paid'
      GROUP BY i.product_name ORDER BY revenue DESC,i.product_name ASC LIMIT 4)
      SELECT r.*, p.id AS product_id,p.description,p.image_urls FROM ranked r LEFT JOIN LATERAL (
        SELECT id,description,image_urls FROM products WHERE tenant_id=:tenant AND name=r.name
        ORDER BY display_order ASC,created_at DESC,id DESC LIMIT 1) p ON true ORDER BY r.revenue DESC,r.name ASC`);
    const counts = await select(`SELECT o.status,count(*)::int AS count FROM orders o WHERE ${scope} GROUP BY o.status`);
    const revenueChart = await select(`WITH daily AS (
      SELECT (o.created_at AT TIME ZONE :timezone)::date AS day,sum(o.total_amount) AS revenue
      FROM orders o WHERE o.tenant_id=:tenant AND o.payment_status='paid'
        AND o.created_at >= (CAST(:previous AS date)::timestamp AT TIME ZONE :timezone)
        AND o.created_at <= CAST(:asOf AS timestamptz) GROUP BY day)
      SELECT to_char(d.day,'YYYY-MM-DD') AS date,COALESCE(c.revenue,0) AS revenue,COALESCE(p.revenue,0) AS previous_revenue
      FROM generate_series(CAST(:start AS date)::timestamp,CAST(:end AS date)::timestamp,interval '1 day') d(day)
      LEFT JOIN daily c ON c.day=d.day::date LEFT JOIN daily p ON p.day=d.day::date-(CAST(:end AS date)-CAST(:start AS date)+1)
      ORDER BY d.day`);
    const calendar = await select(`WITH daily AS (
      SELECT (o.created_at AT TIME ZONE :timezone)::date AS day,count(*)::int AS orders,
        COALESCE(sum(o.total_amount) FILTER (WHERE o.payment_status='paid'),0) AS revenue
      FROM orders o WHERE o.tenant_id=:tenant
        AND o.created_at >= (CAST(:month AS date)::timestamp AT TIME ZONE :timezone)
        AND o.created_at < ((CAST(:month AS date)+interval '1 month') AT TIME ZONE :timezone)
        AND o.created_at <= CAST(:asOf AS timestamptz) GROUP BY day)
      SELECT to_char(d.day,'YYYY-MM-DD') AS date,COALESCE(c.orders,0)::int AS orders,COALESCE(c.revenue,0) AS revenue
      FROM generate_series(CAST(:month AS date)::timestamp,CAST(:month AS date)+interval '1 month'-interval '1 day',interval '1 day') d(day)
      LEFT JOIN daily c ON c.day=d.day::date ORDER BY d.day`);
    const revenue = Number(totals.revenue);
    return { period, totalRevenue:revenue,totalOrders:totals.orders,paidOrders:totals.paid_orders,
      averageOrderValue:totals.paid_orders?revenue/totals.paid_orders:0,
      fulfillmentRate:totals.orders?Number((totals.delivered/totals.orders*100).toFixed(1)):0,
      customers:customers.customers,returningCustomers:customers.returning,
      returningCustomerPercent:customers.customers?Math.round(customers.returning/customers.customers*100):0,
      revenueChart:revenueChart.map(r=>({date:r.date,revenue:Number(r.revenue),previousRevenue:Number(r.previous_revenue)})),
      ordersBreakdown:statuses.map(status=>({status,count:counts.find(r=>r.status===status)?.count??0})),
      topProducts:topProducts.map(p=>({name:p.name,revenue:Number(p.revenue),units:p.units,productId:p.product_id,description:p.description,image:p.image_urls?.[0]??null})),
      topCustomers:topCustomers.map(p=>({name:p.name,orders:p.orders,revenue:Number(p.revenue)})),
      calendar:{month:period.month,days:calendar.map(d=>({date:d.date,orders:d.orders,paidRevenue:Number(d.revenue)}))} };
  });
}
