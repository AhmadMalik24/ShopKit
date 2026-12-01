import { DataTypes } from 'sequelize';
import sequelize from '../connection/index.js';

export default sequelize.define('BankAccount', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false },
  stripe_bank_id: { type: DataTypes.STRING, unique: true },
  last4: { type: DataTypes.STRING },
  bank_name: { type: DataTypes.STRING },
  status: { type: DataTypes.STRING },
  active: { type: DataTypes.BOOLEAN, defaultValue: true },
}, { tableName: 'stripe_bank_accounts', underscored: true, timestamps: true });
