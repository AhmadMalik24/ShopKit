import { DataTypes } from 'sequelize';
import sequelize from '../connection/index.js';
export default sequelize.define('BillingCheckoutKey', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false },
  request_key: { type: DataTypes.STRING(100), allowNull: false },
  billing_checkout_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'billing_checkouts', key: 'id' }, onDelete: 'RESTRICT' },
}, {
  tableName: 'billing_checkout_keys', underscored: true, timestamps: true,
  indexes: [{ fields: ['tenant_id', 'request_key'], unique: true, name: 'billing_checkout_keys_tenant_key_unique' }]
});
