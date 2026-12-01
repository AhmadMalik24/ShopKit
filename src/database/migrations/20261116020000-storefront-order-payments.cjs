'use strict';
module.exports = {
  async up(q, S) {
    await q.sequelize.transaction(async transaction => {
      await q.addColumn('orders', 'checkout_expires_at', { type: S.DATE }, { transaction });
      await q.addColumn('orders', 'checkout_request_key', { type: S.STRING(100) }, { transaction });
      await q.addColumn('orders', 'checkout_fingerprint', { type: S.STRING(64) }, { transaction });
      await q.addIndex('orders', ['tenant_id', 'checkout_request_key'], { unique: true, name: 'orders_checkout_request_key_unique', transaction });
      await q.addColumn('payments', 'amount_cents', { type: S.INTEGER }, { transaction });
      await q.addColumn('payments', 'currency', { type: S.STRING(3), defaultValue: 'usd' }, { transaction });
      for (const field of ['refunded_cents', 'disputed_cents']) await q.addColumn('payments', field, { type: S.INTEGER, allowNull: false, defaultValue: 0 }, { transaction });
      await q.addColumn('payments', 'failure_code', { type: S.STRING }, { transaction });
      // Fail on ambiguous historical duplicates; never delete financial records.
      await q.addIndex('payments', ['order_id'], { unique: true, name: 'payments_order_id_unique', transaction });
      await q.addIndex('payments', ['transaction_id'], { unique: true, name: 'payments_transaction_id_unique', transaction });
      await q.createTable('order_payment_attempts', {
        id: { type: S.UUID, primaryKey: true, allowNull: false },
        payment_id: { type: S.UUID, allowNull: false, references: { model: 'payments', key: 'id' }, onDelete: 'RESTRICT' },
        request_key: { type: S.STRING(100), allowNull: false },
        payment_method_id: { type: S.STRING, allowNull: false },
        created_at: { type: S.DATE, allowNull: false }, updated_at: { type: S.DATE, allowNull: false },
      }, { transaction });
      await q.addIndex('order_payment_attempts', ['payment_id', 'request_key'], { unique: true, name: 'order_payment_attempts_key_unique', transaction });
      await q.sequelize.query(`ALTER TYPE "enum_orders_payment_status" ADD VALUE IF NOT EXISTS 'refunded'`, { transaction });
      await q.sequelize.query(`ALTER TYPE "enum_orders_payment_status" ADD VALUE IF NOT EXISTS 'disputed'`, { transaction });
    });
  },
  async down(q) {
    await q.sequelize.transaction(async transaction => {
      await q.dropTable('order_payment_attempts', { transaction });
      for (const name of ['payments_order_id_unique', 'payments_transaction_id_unique']) await q.removeIndex('payments', name, { transaction });
      for (const field of ['amount_cents', 'currency', 'refunded_cents', 'disputed_cents', 'failure_code']) await q.removeColumn('payments', field, { transaction });
      await q.removeIndex('orders', 'orders_checkout_request_key_unique', { transaction });
      for (const field of ['checkout_expires_at', 'checkout_request_key', 'checkout_fingerprint']) await q.removeColumn('orders', field, { transaction });
      // PostgreSQL enum labels are retained; removing them would require rewriting historical values.
    });
  },
};
