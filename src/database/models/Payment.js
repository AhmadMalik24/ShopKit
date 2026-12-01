import { DataTypes } from 'sequelize';
import sequelize from '../connection/index.js';

const Payment = sequelize.define('Payment', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false },
  order_id: DataTypes.UUID,
  subscription_id: DataTypes.UUID,
  type: { type: DataTypes.ENUM('customer_order', 'subscription'), allowNull: false },
  amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  method: { type: DataTypes.ENUM('cod', 'jazzcash', 'easypaisa', 'card'), allowNull: false },
  status: { type: DataTypes.ENUM('pending', 'completed', 'failed', 'refunded'), defaultValue: 'pending' },
  transaction_id: DataTypes.STRING,
  paid_at: DataTypes.DATE,
  amount_cents: DataTypes.INTEGER,
  currency: { type: DataTypes.STRING(3), defaultValue: 'usd' },
  refunded_cents: { type: DataTypes.INTEGER, defaultValue: 0, allowNull: false },
  disputed_cents: { type: DataTypes.INTEGER, defaultValue: 0, allowNull: false },
  failure_code: DataTypes.STRING,
}, { tableName: 'payments', underscored: true, timestamps: true, indexes: [
  { unique: true, fields: ['order_id'], name: 'payments_order_id_unique' },
  { unique: true, fields: ['transaction_id'], name: 'payments_transaction_id_unique' },
] });
Payment.associate = models => Payment.belongsTo(models.Order, { foreignKey: 'order_id', as: 'order' });
export default Payment;
