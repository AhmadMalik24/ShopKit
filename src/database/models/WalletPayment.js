import { DataTypes } from 'sequelize';
import sequelize from '../connection/index.js';

export default sequelize.define('WalletPayment', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false },
  request_key: { type: DataTypes.STRING },
  amount_cents: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  currency: { type: DataTypes.STRING },
  payment_method_id: { type: DataTypes.STRING },
  stripe_payment_id: { type: DataTypes.STRING, unique: true },
  status: { type: DataTypes.STRING },
  refunded_cents: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  disputed_cents: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
}, { tableName: 'wallet_payments', underscored: true, timestamps: true, indexes: [{ unique: true, fields: ['tenant_id', 'request_key'] }] });
