import { DataTypes } from 'sequelize';
import sequelize from '../connection/index.js';

export default sequelize.define('Withdrawal', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false },
  bank_account_id: { type: DataTypes.UUID, allowNull: false },
  request_key: { type: DataTypes.STRING },
  amount_cents: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  fee_cents: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  net_cents: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  status: { type: DataTypes.STRING },
  stripe_transfer_id: { type: DataTypes.STRING, unique: true },
  stripe_payout_id: { type: DataTypes.STRING, unique: true },
  attempt_started_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
  payout_attempt: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  failure_code: { type: DataTypes.STRING },
}, { tableName: 'wallet_withdrawals', underscored: true, timestamps: true, indexes: [{ unique: true, fields: ['tenant_id', 'request_key'] }] });
