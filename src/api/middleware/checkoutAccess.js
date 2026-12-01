import Joi from 'joi';
const keyPattern = /^[a-zA-Z0-9_-]{8,100}$/;
export function checkoutKey(req, res, next) {
  const key = req.get('Idempotency-Key');
  if ((!key && req.body?.payment_method === 'card') || (key && !keyPattern.test(key))) {
    return res.status(400).json({ success: false, data: null, code: 'idempotency_key_required', error: 'Card checkout requires an Idempotency-Key of 8–100 letters, digits, hyphens or underscores.' });
  }
  req.checkoutKey = key || null;
  next();
}
export function paymentKey(req, res, next) {
  const key = req.get('Idempotency-Key');
  if (!key || !keyPattern.test(key)) return res.status(400).json({ success: false, data: null, code: 'idempotency_key_required', error: 'A stable Idempotency-Key is required for this payment attempt.' });
  req.checkoutKey = key;
  next();
}
export function checkoutId(req, res, next) {
  if (Joi.string().uuid().required().validate(req.params.id).error) return res.status(400).json({ success: false, data: null, error: 'Invalid order ID' });
  req.params.id = req.params.id.toLowerCase();
  next();
}
