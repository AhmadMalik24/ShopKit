import { requireFeature } from '../../middleware/subscription.js';
import express from 'express';
import authenticate from '../../middleware/authenticate.js';
import authorizeStoreOwner from '../../middleware/authorize.js';
import * as orderPayment from '../../controllers/orderPaymentController.js';
import { checkoutId } from '../../middleware/checkoutAccess.js';
import validate from '../../middleware/validate.js';
import * as orderController from '../../controllers/orderController.js';
import { updateOrderStatusSchema } from '../../validations/orderValidation.js';

const router = express.Router();

router.use(authenticate, authorizeStoreOwner, requireFeature('canManageOrders'));

router.get('/', orderController.listOrders);
router.get('/payments', orderPayment.list);
router.get('/:id/payment', checkoutId, orderPayment.detail);
router.get('/:id', orderController.getOrder);
router.put('/:id/status', validate(updateOrderStatusSchema), orderController.updateOrderStatus);

export default router;