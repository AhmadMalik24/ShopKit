import { parsePagination, pageEnvelope } from '../../../utils/pagination.js';
import express from 'express';
import { stripeErrorResponse } from '../../../utils/stripeError.js';
import Joi from 'joi';
import authenticate from '../../middleware/authenticate.js';
import authorizeStoreOwner from '../../middleware/authorize.js';
import onboardingBody from '../../middleware/onboardingBody.js';
import validate from '../../middleware/validate.js';
import { uploadLimiter } from '../../middleware/rateLimiter.js';
import * as service from '../../services/stripeService.js';
import { rechargeSchema, bankSchema, withdrawalSchema, onboardingSchema, personSchema } from '../../validations/stripeValidation.js';
const router = express.Router();
router.use(authenticate, authorizeStoreOwner);
router.use(uploadLimiter);
const paginated = fn => run(async req => { const page = parsePagination(req.query); return pageEnvelope(await fn(req, page), page); }, true);
const run = (fn, paged = false) => async (req, res) => {
  try { const result = await fn(req); res.json(paged ? result : { success: true, data: result, error: null }); }
  catch (error) {
    const result = stripeErrorResponse(error, !!req.paymentKey);
    console.error('Stripe API request failed', { path: req.path, type: error.type || error.name, code: error.code, requestId: error.requestId });
    res.status(result.status).json({ success: false, data: error.publicData || null, error: result.error, code: result.code, requestId: result.requestId });
  }
};
function key(req, res, next) {
  const value = req.get('Idempotency-Key');
  if (!value || !/^[a-zA-Z0-9_-]{8,100}$/.test(value)) return res.status(400).json({ success: false, data: null, error: 'Idempotency-Key header must contain 8–100 letters, digits, hyphens or underscores' });
  req.paymentKey = value;
  next();
}
function uuid(req, res, next) {
  if (Joi.string().uuid().validate(req.params.id).error) return res.status(400).json({ error: 'Invalid ID' });
  next();
}
router.get('/wallet', run(req => service.balance(req.user.tenant_id)));
router.get('/transactions', paginated((req, page) => service.listTransactions(req.user.tenant_id, page)));
router.get('/payments', paginated((req, page) => service.listPayments(req.user.tenant_id, page)));
router.post('/wallet/recharge', key, validate(rechargeSchema), run(req => service.recharge(req.user.tenant_id, req.body, req.paymentKey)));
router.put('/onboarding', onboardingBody, validate(onboardingSchema), run(req => service.onboarding(req.user.tenant_id, req.body, req)));
router.get('/onboarding', run(req => service.onboardingStatus(req.user.tenant_id)));
router.post('/onboarding/persons', key, validate(personSchema), run(req => service.submitPerson(req.user.tenant_id, req.body, req.paymentKey)));
router.post('/bank-accounts', key, validate(bankSchema), run(req => service.addBank(req.user.tenant_id, req.body, req.paymentKey)));
router.get('/bank-accounts', paginated((req, page) => service.listBanks(req.user.tenant_id, page)));
router.delete('/bank-accounts/:id', uuid, run(req => service.removeBank(req.user.tenant_id, req.params.id)));
router.post('/withdrawals', key, validate(withdrawalSchema), run(req => service.withdraw(req.user.tenant_id, req.body, req.paymentKey)));
router.get('/withdrawals', paginated((req, page) => service.listWithdrawals(req.user.tenant_id, page)));
router.post('/withdrawals/:id/retry', uuid, run(req => service.retryPayout(req.user.tenant_id, req.params.id)));
export default router;
