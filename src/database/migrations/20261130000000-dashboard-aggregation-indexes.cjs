'use strict';
// Concurrent creation avoids blocking order writes on larger stores. No enclosing transaction.
module.exports = {
  async up(q) {
    await q.sequelize.query('CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_tenant_created_summary_idx ON orders (tenant_id, created_at)');
    await q.sequelize.query('CREATE INDEX CONCURRENTLY IF NOT EXISTS order_items_tenant_order_summary_idx ON order_items (tenant_id, order_id)');
  },
  async down(q) {
    await q.sequelize.query('DROP INDEX CONCURRENTLY IF EXISTS order_items_tenant_order_summary_idx');
    await q.sequelize.query('DROP INDEX CONCURRENTLY IF EXISTS orders_tenant_created_summary_idx');
  },
};
