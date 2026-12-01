import { DataTypes } from 'sequelize';
import sequelize from '../connection/index.js';

export default sequelize.define('WalletEntry', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false },
  entry_key: { type: DataTypes.STRING, unique: true, allowNull: false },
  amount_cents: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  kind: { type: DataTypes.STRING },
  reference_id: { type: DataTypes.STRING },
}, { tableName: 'wallet_entries', underscored: true, timestamps: true });
