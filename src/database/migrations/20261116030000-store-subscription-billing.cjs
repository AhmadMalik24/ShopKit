'use strict';
module.exports = {
  async up(q, S) {
    const days = Number(process.env.BILLING_TRIAL_DAYS ?? 14);
    if (!Number.isInteger(days) || days < 0 || days > 90) throw new Error('Invalid BILLING_TRIAL_DAYS');
    await q.sequelize.transaction(async transaction => {
      await q.sequelize.query(`ALTER TABLE tenants ALTER COLUMN subscription_status DROP DEFAULT;
        ALTER TABLE tenants ALTER COLUMN subscription_status TYPE VARCHAR(255) USING subscription_status::text;
        ALTER TABLE tenants ALTER COLUMN subscription_status SET DEFAULT 'trialing';
        UPDATE tenants SET subscription_status = CASE subscription_status WHEN 'trial' THEN 'trialing' WHEN 'cancelled' THEN 'canceled' WHEN 'suspended' THEN 'unpaid' ELSE subscription_status END;`, { transaction });
      for (const name of ['stripe_customer_id', 'stripe_subscription_id', 'stripe_price_id', 'billing_invoice_id']) await q.addColumn('tenants', name, { type: S.STRING }, { transaction });
      for (const name of ['current_period_end', 'trial_ends_at', 'billing_verified_at', 'billing_paid_through', 'billing_payment_failed_at', 'billing_customer_started_at']) await q.addColumn('tenants', name, { type: S.DATE }, { transaction });
      for (const name of ['cancel_at_period_end', 'billing_paused']) await q.addColumn('tenants', name, { type: S.BOOLEAN, allowNull: false, defaultValue: false }, { transaction });
      await q.sequelize.query(`UPDATE tenants SET trial_ends_at = created_at + INTERVAL '${days} days' WHERE subscription_status = 'trialing'`, { transaction });
      for (const name of ['stripe_customer_id', 'stripe_subscription_id']) await q.addIndex('tenants', [name], { unique: true, name: `tenants_${name}_unique`, transaction });
      await q.createTable('billing_checkouts', {
        id: { type: S.UUID, primaryKey: true, allowNull: false },
        tenant_id: { type: S.UUID, allowNull: false, references: { model: 'tenants', key: 'id' }, onDelete: 'RESTRICT' },
        request_key: { type: S.STRING(100), allowNull: false }, plan_key: { type: S.STRING, allowNull: false },
        stripe_price_id: { type: S.STRING, allowNull: false }, stripe_session_id: { type: S.STRING, unique: true },
        status: { type: S.STRING, allowNull: false, defaultValue: 'pending' }, expires_at: { type: S.DATE, allowNull: false },
        created_at: { type: S.DATE, allowNull: false }, updated_at: { type: S.DATE, allowNull: false },
      }, { transaction });
      await q.addIndex('billing_checkouts', ['tenant_id', 'request_key'], { unique: true, name: 'billing_checkouts_tenant_key_unique', transaction });
      await q.createTable('billing_events', {
        event_id: { type: S.STRING, primaryKey: true, allowNull: false },
        tenant_id: { type: S.UUID, allowNull: false, references: { model: 'tenants', key: 'id' }, onDelete: 'RESTRICT' },
        event_type: { type: S.STRING, allowNull: false },
        created_at: { type: S.DATE, allowNull: false }, updated_at: { type: S.DATE, allowNull: false },
      }, { transaction });
    });
  },
  async down(q) {
    await q.sequelize.transaction(async transaction => {
      await q.dropTable('billing_events', { transaction });await q.dropTable('billing_checkouts', { transaction });
      for (const name of ['stripe_customer_id', 'stripe_subscription_id']) await q.removeIndex('tenants', `tenants_${name}_unique`, { transaction });
      for (const name of ['stripe_customer_id', 'stripe_subscription_id', 'stripe_price_id', 'billing_invoice_id', 'current_period_end', 'trial_ends_at', 'billing_verified_at', 'billing_paid_through', 'billing_payment_failed_at', 'billing_customer_started_at', 'cancel_at_period_end', 'billing_paused']) await q.removeColumn('tenants', name, { transaction });
      // Canonical status strings are retained; never rewrite historical Stripe states.
    });
  },
};
