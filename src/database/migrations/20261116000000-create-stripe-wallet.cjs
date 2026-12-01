'use strict';
module.exports = {
  async up(q, S) {
    await q.sequelize.transaction(async transaction => {
      await q.createTable('stripe_accounts', {
        id: { type: S.UUID, primaryKey: true, allowNull: false },
        tenant_id: { type: S.UUID, allowNull: false, unique: true, references: { model: 'tenants', key: 'id' }, onDelete: 'RESTRICT' },
        stripe_customer_id: { type: S.STRING, unique: true },
        stripe_account_id: { type: S.STRING, unique: true },
        balance_cents: { type: S.INTEGER, allowNull: false, defaultValue: 0 },
        charges_enabled: { type: S.BOOLEAN, defaultValue: false },
        payouts_enabled: { type: S.BOOLEAN, defaultValue: false },
        details_submitted: { type: S.BOOLEAN, defaultValue: false },
        requirements: { type: S.JSONB, defaultValue: {} },
        capabilities: { type: S.JSONB, defaultValue: {} },
        created_at: { type: S.DATE, allowNull: false },
        updated_at: { type: S.DATE, allowNull: false },
      }, { transaction });
      await q.addIndex('stripe_accounts', ['tenant_id', 'created_at'], { transaction });
      await q.createTable('wallet_payments', {
        id: { type: S.UUID, primaryKey: true, allowNull: false },
        tenant_id: { type: S.UUID, allowNull: false, references: { model: 'tenants', key: 'id' }, onDelete: 'RESTRICT' },
        request_key: { type: S.STRING },
        amount_cents: { type: S.INTEGER, allowNull: false, defaultValue: 0 },
        currency: { type: S.STRING },
        payment_method_id: { type: S.STRING },
        stripe_payment_id: { type: S.STRING, unique: true },
        status: { type: S.STRING },
        refunded_cents: { type: S.INTEGER, allowNull: false, defaultValue: 0 },
        disputed_cents: { type: S.INTEGER, allowNull: false, defaultValue: 0 },
        created_at: { type: S.DATE, allowNull: false },
        updated_at: { type: S.DATE, allowNull: false },
      }, { transaction });
      await q.addIndex('wallet_payments', ['tenant_id', 'request_key'], { unique: true, transaction });
      await q.addIndex('wallet_payments', ['tenant_id', 'created_at'], { transaction });
      await q.createTable('stripe_bank_accounts', {
        id: { type: S.UUID, primaryKey: true, allowNull: false },
        tenant_id: { type: S.UUID, allowNull: false, references: { model: 'tenants', key: 'id' }, onDelete: 'RESTRICT' },
        stripe_bank_id: { type: S.STRING, unique: true },
        last4: { type: S.STRING },
        bank_name: { type: S.STRING },
        status: { type: S.STRING },
        active: { type: S.BOOLEAN, defaultValue: true },
        created_at: { type: S.DATE, allowNull: false },
        updated_at: { type: S.DATE, allowNull: false },
      }, { transaction });
      await q.addIndex('stripe_bank_accounts', ['tenant_id', 'created_at'], { transaction });
      await q.createTable('wallet_withdrawals', {
        id: { type: S.UUID, primaryKey: true, allowNull: false },
        tenant_id: { type: S.UUID, allowNull: false, references: { model: 'tenants', key: 'id' }, onDelete: 'RESTRICT' },
        bank_account_id: { type: S.UUID, allowNull: false, references: { model: 'stripe_bank_accounts', key: 'id' }, onDelete: 'RESTRICT' },
        request_key: { type: S.STRING },
        amount_cents: { type: S.INTEGER, allowNull: false, defaultValue: 0 },
        fee_cents: { type: S.INTEGER, allowNull: false, defaultValue: 0 },
        net_cents: { type: S.INTEGER, allowNull: false, defaultValue: 0 },
        status: { type: S.STRING },
        stripe_transfer_id: { type: S.STRING, unique: true },
        stripe_payout_id: { type: S.STRING, unique: true },
        attempt_started_at: { type: S.DATE, allowNull: false, defaultValue: S.literal('CURRENT_TIMESTAMP') },
        payout_attempt: { type: S.INTEGER, allowNull: false, defaultValue: 0 },
        failure_code: { type: S.STRING },
        created_at: { type: S.DATE, allowNull: false },
        updated_at: { type: S.DATE, allowNull: false },
      }, { transaction });
      await q.addIndex('wallet_withdrawals', ['tenant_id', 'request_key'], { unique: true, transaction });
      await q.addIndex('wallet_withdrawals', ['tenant_id', 'created_at'], { transaction });
      await q.createTable('wallet_entries', {
        id: { type: S.UUID, primaryKey: true, allowNull: false },
        tenant_id: { type: S.UUID, allowNull: false, references: { model: 'tenants', key: 'id' }, onDelete: 'RESTRICT' },
        entry_key: { type: S.STRING, unique: true, allowNull: false },
        amount_cents: { type: S.INTEGER, allowNull: false, defaultValue: 0 },
        kind: { type: S.STRING },
        reference_id: { type: S.STRING },
        created_at: { type: S.DATE, allowNull: false },
        updated_at: { type: S.DATE, allowNull: false },
      }, { transaction });
      await q.addIndex('wallet_entries', ['tenant_id', 'created_at'], { transaction });
      await q.createTable('stripe_events', {
        id: { type: S.UUID, primaryKey: true, allowNull: false },
        event_id: { type: S.STRING, unique: true, allowNull: false },
        event_type: { type: S.STRING },
        created_at: { type: S.DATE, allowNull: false },
        updated_at: { type: S.DATE, allowNull: false },
      }, { transaction });
      
    });
  },
  async down(q) {
    await q.sequelize.transaction(async transaction => {
      await q.dropTable('stripe_events', { transaction });
      await q.dropTable('wallet_entries', { transaction });
      await q.dropTable('wallet_withdrawals', { transaction });
      await q.dropTable('stripe_bank_accounts', { transaction });
      await q.dropTable('wallet_payments', { transaction });
      await q.dropTable('stripe_accounts', { transaction });
    });
  }
};
