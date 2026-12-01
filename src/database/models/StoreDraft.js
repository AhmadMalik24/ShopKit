import { DataTypes } from 'sequelize';
import sequelize from '../connection/index.js';
export default sequelize.define('StoreDraft', {
  tenant_id: { type: DataTypes.UUID, primaryKey: true, references: { model: 'tenants', key: 'id' }, onDelete: 'RESTRICT' },
  revision: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  blocks: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
  page_metadata: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
}, { tableName: 'store_drafts', underscored: true, timestamps: true });
