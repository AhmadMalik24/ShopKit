import { requireFeature } from '../../middleware/subscription.js';
// src/api/routes/v1/publicRoutes.js
import express from 'express';
import tenantResolver from '../../middleware/tenantResolver.js';
import * as publicController from '../../controllers/publicController.js';
import * as orderController from '../../controllers/orderController.js';
import validate from '../../middleware/validate.js';
import { checkoutKey, paymentKey, checkoutId } from '../../middleware/checkoutAccess.js';
import * as orderPayment from '../../controllers/orderPaymentController.js';
import { publicPaymentLimiter } from '../../middleware/rateLimiter.js';
import { createOrderSchema, orderPaymentSchema } from '../../validations/orderValidation.js';
import { publicOrderLimiter } from '../../middleware/rateLimiter.js';
const router = express.Router();

// Every route in this file first resolves the tenant from the header/query
router.use(tenantResolver);

router.get('/tenant', publicController.getTenant);
router.get('/blocks', publicController.getBlocks);
router.get('/products', publicController.getProducts);

router.post('/orders', requireFeature('canAcceptOrders', true), publicOrderLimiter, validate(createOrderSchema), checkoutKey, orderController.createOrder);

router.post('/orders/:id/payment', requireFeature('canAcceptOrders', true), publicPaymentLimiter, checkoutId, paymentKey, validate(orderPaymentSchema), orderPayment.pay);
router.get('/orders/:id/payment', checkoutId, orderPayment.status);

export default router;