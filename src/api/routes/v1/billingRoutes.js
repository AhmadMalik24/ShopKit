import { operationStatus } from '../../services/billingOperationService.js';
import { billingStatusLimiter } from '../../middleware/rateLimiter.js';
import express from 'express';
import { billingCheckoutSchema } from '../../validations/billingValidation.js';
import authenticate from '../../middleware/authenticate.js';
import authorizeStoreOwner from '../../middleware/authorize.js';
import validate from '../../middleware/validate.js';
import { uploadLimiter } from '../../middleware/rateLimiter.js';
import { stripeErrorResponse } from '../../../utils/stripeError.js';
import * as billing from '../../services/billingService.js';
import * as invoices from '../../services/billingInvoiceService.js';
const router = express.Router();
const run = fn => async (req, res) => {
  try { res.set('Cache-Control', 'no-store');const data = await fn(req);if (data?.pollAfterSeconds) res.set('Retry-After', String(data.pollAfterSeconds));res.json({ success: true, data, error: null }); }
  catch (error) { const result = stripeErrorResponse(error, !!req.billingKey);
    console.error('Billing request failed', { code: error.code, type: error.name, requestId: error.requestId });
    res.status(result.status).json({ success: false, data: null, error: result.error, code: result.code, requestId: result.requestId });
  }
};
router.get('/plans', run(() => billing.listPlans()));
router.use(authenticate, authorizeStoreOwner);
router.get('/operations/:id', billingStatusLimiter, run(req => operationStatus(req.user.tenant_id, req.params.id)));
router.use(uploadLimiter);
router.get('/subscription', run(req => billing.getSubscription(req.user.tenant_id)));
router.get('/invoices', run(req => invoices.listInvoices(req.user.tenant_id, req.query.cursor)));
router.get('/invoices/:id', run(req => invoices.getInvoice(req.user.tenant_id, req.params.id)));
router.post('/checkout-session', (req, res, next) => {
  const key = req.get('Idempotency-Key');
  if (!key || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) return res.status(400).json({ success: false, data: null, code: 'idempotency_key_required', error: 'A stable Idempotency-Key of 8–100 letters, digits, hyphens or underscores is required.' });
  req.billingKey = key;next();
}, validate(billingCheckoutSchema), run(req => billing.createCheckout(req.user.tenant_id, req.user.user_id, req.body.plan, req.billingKey)));
router.post('/portal-session', run(req => billing.createPortal(req.user.tenant_id)));
export default router;
