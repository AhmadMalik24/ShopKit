import { DataTypes } from 'sequelize';
import sequelize from '../connection/index.js';

export default sequelize.define('StripeAccount', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, unique: true },
  stripe_customer_id: { type: DataTypes.STRING, unique: true },
  stripe_account_id: { type: DataTypes.STRING, unique: true },
  balance_cents: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  charges_enabled: { type: DataTypes.BOOLEAN, defaultValue: false },
  payouts_enabled: { type: DataTypes.BOOLEAN, defaultValue: false },
  details_submitted: { type: DataTypes.BOOLEAN, defaultValue: false },
  requirements: { type: DataTypes.JSONB, defaultValue: {} },
  capabilities: { type: DataTypes.JSONB, defaultValue: {} },
}, { tableName: 'stripe_accounts', underscored: true, timestamps: true });
