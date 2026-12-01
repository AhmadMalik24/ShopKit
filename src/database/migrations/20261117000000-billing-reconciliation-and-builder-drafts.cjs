'use strict';
module.exports = {
  async up(q, S) {
    await q.sequelize.transaction(async transaction => {
      await q.addColumn('tenants', 'billing_reconcile_after', { type: S.DATE }, { transaction });
      for (const field of ['reconciled_at', 'reconcile_after']) await q.addColumn('billing_checkouts', field, { type: S.DATE }, { transaction });
      await q.addColumn('billing_checkouts', 'reconciliation_failures', { type: S.INTEGER, allowNull: false, defaultValue: 0 }, { transaction });
      await q.addColumn('billing_checkouts', 'reconciliation_error', { type: S.STRING(100) }, { transaction });
      await q.addColumn('billing_checkouts', 'status_snapshot', { type: S.JSONB }, { transaction });
      const times = { created_at: { type: S.DATE, allowNull: false }, updated_at: { type: S.DATE, allowNull: false } };
      await q.createTable('billing_webhook_deliveries', {
        event_id: { type: S.STRING, primaryKey: true }, event_type: { type: S.STRING, allowNull: false },
        attempts: { type: S.INTEGER, allowNull: false, defaultValue: 0 }, last_attempt_at: S.DATE,
        processed_at: S.DATE, error_code: S.STRING(100), error_type: S.STRING(100), request_id: S.STRING, ...times,
      }, { transaction });
      await q.createTable('store_drafts', {
        tenant_id: { type: S.UUID, primaryKey: true, references: { model: 'tenants', key: 'id' }, onDelete: 'RESTRICT' },
        revision: { type: S.INTEGER, allowNull: false, defaultValue: 0 },
        blocks: { type: S.JSONB, allowNull: false, defaultValue: [] },
        page_metadata: { type: S.JSONB, allowNull: false, defaultValue: {} }, ...times,
      }, { transaction });
      await q.createTable('store_draft_saves', {
        id: { type: S.UUID, primaryKey: true, allowNull: false },
        tenant_id: { type: S.UUID, allowNull: false, references: { model: 'store_drafts', key: 'tenant_id' }, onDelete: 'RESTRICT' },
        request_key: { type: S.STRING(100), allowNull: false }, fingerprint: { type: S.STRING(64), allowNull: false },
        saved_revision: { type: S.INTEGER, allowNull: false }, id_map: { type: S.JSONB, allowNull: false }, ...times,
      }, { transaction });
      await q.addIndex('store_draft_saves', ['tenant_id', 'request_key'], { unique: true, name: 'store_draft_saves_tenant_key_unique', transaction });
    });
  },
  async down(q) {
    await q.sequelize.transaction(async transaction => {
      for (const name of ['store_draft_saves', 'store_drafts', 'billing_webhook_deliveries']) await q.dropTable(name, { transaction });
      for (const field of ['reconciled_at', 'reconcile_after', 'reconciliation_failures', 'reconciliation_error', 'status_snapshot']) await q.removeColumn('billing_checkouts', field, { transaction });
      await q.removeColumn('tenants', 'billing_reconcile_after', { transaction });
    });
  },
};
