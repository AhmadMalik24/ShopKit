import { DataTypes } from 'sequelize';
import sequelize from '../connection/index.js';
export default sequelize.define('BillingEvent', {
  event_id: { type: DataTypes.STRING, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false },
  event_type: { type: DataTypes.STRING, allowNull: false },
}, { tableName: 'billing_events', underscored: true, timestamps: true });
