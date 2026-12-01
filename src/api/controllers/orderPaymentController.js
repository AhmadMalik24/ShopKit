import { parsePagination, pageEnvelope } from '../../utils/pagination.js';
import * as service from '../services/orderPaymentService.js';
import { stripeErrorResponse } from '../../utils/stripeError.js';
const paginated = fn => run(async req => { const page = parsePagination(req.query); return pageEnvelope(await fn(req, page), page); }, true);
const run = (fn, paged = false) => async (req, res) => {
  try { const result = await fn(req); return res.json(paged ? result : { success: true, data: result, error: null }); }
  catch (error) {
    const result = stripeErrorResponse(error, !!req.checkoutKey);
    console.error('Order payment request failed', { code: error.code, type: error.name, requestId: error.requestId });
    return res.status(result.status).json({ success: false, data: null, error: result.error, code: result.code, requestId: result.requestId });
  }
};
export const pay = run(req => service.payOrder(req.tenant.id, req.params.id, req.get('X-Checkout-Token'), req.body, req.checkoutKey));
export const status = run(req => service.orderPaymentStatus(req.tenant.id, req.params.id, req.get('X-Checkout-Token')));
export const list = paginated((req, page) => service.listOrderPayments(req.user.tenant_id, page));
export const detail = run(req => service.getOrderPayment(req.user.tenant_id, req.params.id));
