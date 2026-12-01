import { DataTypes } from 'sequelize';
import sequelize from '../connection/index.js';

export default sequelize.define('StripeEvent', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  event_id: { type: DataTypes.STRING, unique: true, allowNull: false },
  event_type: { type: DataTypes.STRING },
}, { tableName: 'stripe_events', underscored: true, timestamps: true });
