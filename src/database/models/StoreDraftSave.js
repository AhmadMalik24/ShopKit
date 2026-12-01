import { DataTypes } from 'sequelize';
import sequelize from '../connection/index.js';
export default sequelize.define('StoreDraftSave', {
  id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
  tenant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'store_drafts', key: 'tenant_id' }, onDelete: 'RESTRICT' },
  request_key: { type: DataTypes.STRING(100), allowNull: false },
  fingerprint: { type: DataTypes.STRING(64), allowNull: false },
  saved_revision: { type: DataTypes.INTEGER, allowNull: false }, id_map: { type: DataTypes.JSONB, allowNull: false },
}, { tableName: 'store_draft_saves', underscored: true, timestamps: true,
  indexes: [{ fields: ['tenant_id', 'request_key'], unique: true, name: 'store_draft_saves_tenant_key_unique' }] });
