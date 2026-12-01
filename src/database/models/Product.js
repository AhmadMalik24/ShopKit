// src/database/models/Product.js
import pkg from 'sequelize';
const { DataTypes } = pkg;
import sequelize from '../connection/index.js';

const Product = sequelize.define(
    'Product',
    {
        id: {
            type: DataTypes.UUID,
            defaultValue: DataTypes.UUIDV4,
            primaryKey: true,
        },
        tenant_id: {
            type: DataTypes.UUID,
            allowNull: false,
        },
        name: {
            type: DataTypes.STRING(255),
            allowNull: false,
        },
        description: {
            type: DataTypes.TEXT,
            allowNull: true,
        },
        price: {
            type: DataTypes.DECIMAL(10, 2),
            allowNull: false,
        },
        stock: {
            type: DataTypes.INTEGER,
            allowNull: true,
            defaultValue: null,
            validate: { min: 0, max: 2147483647, isInt: true },
        },
        image_urls: {
            type: DataTypes.JSONB,
            defaultValue: [],
        },
        category: {
            type: DataTypes.STRING(100),
            allowNull: true,
        },
        is_available: {
            type: DataTypes.BOOLEAN,
            defaultValue: true,
        },
        display_order: {
            type: DataTypes.INTEGER,
            defaultValue: 0,
        },
    },
    {
        tableName: 'products',
        timestamps: true,
        underscored: true,
    }
);

Product.associate = (models) => {
    Product.belongsTo(models.Tenant, {
        foreignKey: 'tenant_id',
        as: 'tenant',
    });
    Product.hasMany(models.OrderItem, {   // ← add this back
    foreignKey: 'product_id',
    as: 'orderItems',
  });
};

export default Product;