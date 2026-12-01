import { DataTypes } from 'sequelize';
import sequelize from '../connection/index.js';
export default sequelize.define('OrderPaymentAttempt', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  payment_id: { type: DataTypes.UUID, allowNull: false },
  request_key: { type: DataTypes.STRING(100), allowNull: false },
  payment_method_id: { type: DataTypes.STRING, allowNull: false },
}, { tableName: 'order_payment_attempts', underscored: true, timestamps: true,
  indexes: [{ unique: true, fields: ['payment_id', 'request_key'], name: 'order_payment_attempts_key_unique' }] });
