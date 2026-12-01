import { parsePagination, pageEnvelope } from '../../utils/pagination.js';
// src/api/controllers/orderController.js
import * as orderService from '../services/orderService.js';

export async function createOrder(req, res) {
  try {
    const result = await orderService.createOrder(req.tenant.id, req.body, req.checkoutKey);
    return res.status(201).json({ success: true, data: result, error: null });
  } catch (error) {
    const rejected = [400, 403, 409].includes(error.status);
    if (!rejected) console.error('Public order creation failed', { type: error.name });
    return res.status(rejected ? error.status : 500).json({
      success: false, data: null, code: rejected ? error.code : 'order_creation_failed',
      error: rejected ? error.message : 'Unable to create the order. Please try again later.',
    });
  }
}

export async function listOrders(req, res) {
  try {
    const page = parsePagination(req.query);
    const orders = await orderService.listOrders(req.user.tenant_id, page);
    return res.json(pageEnvelope(orders, page));
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, data: null, error: error.message, code: error.code });
  }
}

export async function getOrder(req, res) {
  try {
    const order = await orderService.getOrderById(
      req.user.tenant_id,
      req.params.id
    );
    return res.json({ success: true, data: order, error: null });
  } catch (error) {
    return res.status(404).json({ success: false, data: null, error: error.message });
  }
}

export async function updateOrderStatus(req, res) {
  try {
    const order = await orderService.updateOrderStatus(
      req.user.tenant_id,
      req.params.id,
      req.body.status
    );
    return res.json({ success: true, data: order, error: null });
  } catch (error) {
    return res.status(400).json({ success: false, data: null, error: error.message });
  }
}