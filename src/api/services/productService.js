import { pageOptions } from '../../utils/pagination.js';
// src/api/services/productService.js
import models, { sequelize } from '../../database/models/index.js';
import { assertFeature } from '../../utils/subscriptionAccess.js';
import { billingError } from '../../config/billing.js';
import { deleteFile } from './uploadService.js';
const { Product } = models;

export async function listProducts(tenantId, page = null) {
  return await Product.findAll({
        ...pageOptions(page),
    where: { tenant_id: tenantId },
    order: [['display_order', 'ASC'], ['created_at', 'DESC'], ['id', 'DESC']],
  });
}

export async function getProductById(tenantId, productId) {
  const product = await Product.findOne({
    where: { id: productId, tenant_id: tenantId },
  });
  if (!product) throw new Error('Product not found');
  return product;
}

export async function createProduct(tenantId, data) {
  return sequelize.transaction(async transaction => {
    const tenant = await models.Tenant.findByPk(tenantId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!tenant) throw billingError('Store not found', 'store_not_found', 404);
    const access = assertFeature(tenant, 'canManageProducts');
    const count = await Product.count({ where: { tenant_id: tenantId }, transaction });
    if (access.limits.products !== null && count >= access.limits.products) throw billingError('Product limit reached for this plan. Upgrade or remove a product.', 'plan_product_limit_reached', 403);
    return Product.create({ tenant_id: tenantId, name: data.name, description: data.description || null,
      price: data.price, stock: data.stock ?? null, image_urls: data.image_urls || [], category: data.category || null,
      is_available: data.is_available !== undefined ? data.is_available : true,
      display_order: data.display_order ?? count }, { transaction });
  });
}

export async function updateProduct(tenantId, productId, data) {
  const product = await Product.findOne({
    where: { id: productId, tenant_id: tenantId },
  });
  if (!product) throw new Error('Product not found');

  const updates = {};
  if (data.stock !== undefined) updates.stock = data.stock;
  if (data.name !== undefined) updates.name = data.name;
  if (data.description !== undefined) updates.description = data.description;
  if (data.price !== undefined) updates.price = data.price;
  if (data.image_urls !== undefined) updates.image_urls = data.image_urls;
  if (data.category !== undefined) updates.category = data.category;
  if (data.is_available !== undefined) updates.is_available = data.is_available;
  if (data.display_order !== undefined) updates.display_order = data.display_order;

  await product.update(updates);
  return product;
}

export async function deleteProduct(tenantId, productId) {
  const product = await Product.findOne({
    where: { id: productId, tenant_id: tenantId },
  });
  if (!product) throw new Error('Product not found');

  // Delete the product's images from Supabase Storage
  for (const imageUrl of product.image_urls) {
    //const path = imageUrl.split('/').pop();
    console.log(`Deleting image from Supabase: ${imageUrl}`);
    await deleteFile(imageUrl);
  }

  await product.destroy();
  return { success: true };
}

export async function reorderProducts(tenantId, productsOrder) {
  const ids = productsOrder.map((p) => p.id);
  const owned = await Product.findAll({
    where: { id: ids, tenant_id: tenantId },
    attributes: ['id'],
  });

  if (owned.length !== ids.length) {
    throw new Error('One or more products do not belong to this tenant');
  }

  const transaction = await Product.sequelize.transaction();
  try {
    for (const item of productsOrder) {
      await Product.update(
        { display_order: item.display_order },
        { where: { id: item.id, tenant_id: tenantId }, transaction }
      );
    }
    await transaction.commit();
    return await listProducts(tenantId);
  } catch (error) {
    await transaction.rollback();
    throw error;
  }
}