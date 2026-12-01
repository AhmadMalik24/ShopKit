import { DataTypes } from 'sequelize';
import sequelize from '../connection/index.js';
export default sequelize.define('BillingWebhookDelivery', {
  event_id: { type: DataTypes.STRING, primaryKey: true }, event_type: { type: DataTypes.STRING, allowNull: false },
  attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 }, last_attempt_at: DataTypes.DATE,
  processed_at: DataTypes.DATE, error_code: DataTypes.STRING(100), error_type: DataTypes.STRING(100), request_id: DataTypes.STRING,
}, { tableName: 'billing_webhook_deliveries', underscored: true, timestamps: true });
