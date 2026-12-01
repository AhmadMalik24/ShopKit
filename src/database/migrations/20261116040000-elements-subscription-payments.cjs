'use strict';
module.exports = {
  async up(q, S) {
    await q.sequelize.transaction(async transaction => {
      // Existing records are hosted attempts. New application writes explicitly use elements.
      await q.addColumn('billing_checkouts', 'flow', { type: S.STRING, allowNull: false, defaultValue: 'hosted' }, { transaction });
      await q.addColumn('billing_checkouts', 'stripe_subscription_id', { type: S.STRING }, { transaction });
      await q.addColumn('billing_checkouts', 'stripe_invoice_id', { type: S.STRING }, { transaction });
      await q.addColumn('billing_checkouts', 'subscription_started_at', { type: S.DATE }, { transaction });
      await q.createTable('billing_checkout_keys', {
        id: { type: S.UUID, primaryKey: true, allowNull: false }, tenant_id: { type: S.UUID, allowNull: false },
        request_key: { type: S.STRING(100), allowNull: false },
        billing_checkout_id: { type: S.UUID, allowNull: false, references: { model: 'billing_checkouts', key: 'id' }, onDelete: 'RESTRICT' },
        created_at: { type: S.DATE, allowNull: false }, updated_at: { type: S.DATE, allowNull: false },
      }, { transaction });
      await q.addIndex('billing_checkout_keys', ['tenant_id', 'request_key'], { unique: true, name: 'billing_checkout_keys_tenant_key_unique', transaction });
      await q.addIndex('billing_checkouts', ['stripe_subscription_id'], { unique: true, name: 'billing_checkouts_subscription_unique', transaction });
    });
  },
  async down(q) {
    await q.sequelize.transaction(async transaction => {
      await q.dropTable('billing_checkout_keys', { transaction });
      await q.removeIndex('billing_checkouts', 'billing_checkouts_subscription_unique', { transaction });
      for (const name of ['flow', 'stripe_subscription_id', 'stripe_invoice_id', 'subscription_started_at']) await q.removeColumn('billing_checkouts', name, { transaction });
    });
  },
};
