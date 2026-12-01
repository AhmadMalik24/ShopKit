import { DataTypes } from 'sequelize';
import sequelize from '../connection/index.js';
export default sequelize.define('BillingCheckout', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false },
  request_key: { type: DataTypes.STRING(100), allowNull: false },
  plan_key: { type: DataTypes.STRING, allowNull: false },
  stripe_price_id: { type: DataTypes.STRING, allowNull: false },
  flow: { type: DataTypes.STRING, allowNull: false, defaultValue: 'elements' },
  stripe_subscription_id: DataTypes.STRING,
  stripe_invoice_id: DataTypes.STRING,
  reconciled_at: DataTypes.DATE,
  reconcile_after: DataTypes.DATE,
  reconciliation_failures: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  reconciliation_error: DataTypes.STRING(100),
  status_snapshot: DataTypes.JSONB,
  subscription_started_at: DataTypes.DATE,
  stripe_session_id: { type: DataTypes.STRING, unique: true },
  status: { type: DataTypes.STRING, defaultValue: 'pending', allowNull: false },
  expires_at: { type: DataTypes.DATE, allowNull: false },
}, { tableName: 'billing_checkouts', underscored: true, timestamps: true, indexes: [{ fields: ['stripe_subscription_id'], unique: true, name: 'billing_checkouts_subscription_unique' }, { fields: ['tenant_id', 'request_key'], unique: true, name: 'billing_checkouts_tenant_key_unique' }] });
