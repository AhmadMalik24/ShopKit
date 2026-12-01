// src/api/validations/orderValidation.js
import Joi from 'joi';

export const createOrderSchema = Joi.object({
  customer_name: Joi.string().trim().min(1).max(255).required(),
  customer_phone: Joi.string().trim().min(6).max(20).required(),
  delivery_address: Joi.string().trim().max(2000).when('delivery_type', {
    is: Joi.valid('local_delivery', 'courier'),
    then: Joi.string().min(5).required(),
    otherwise: Joi.string().allow('').optional(),
  }),
  delivery_type: Joi.string()
    .valid('pickup', 'local_delivery', 'courier')
    .default('local_delivery'),
  payment_method: Joi.string()
    .valid('cod', 'card')
    .default('cod'),
  notes: Joi.string().max(2000).allow('').optional(),
  items: Joi.array()
    .items(
      Joi.object({
        product_id: Joi.string().uuid().lowercase().required(),
        quantity: Joi.number().integer().min(1).max(2147483647).required(),
      })
    )
    .min(1)
    .max(100)
    .unique('product_id')
    .required(),
}).required();

export const updateOrderStatusSchema = Joi.object({
  status: Joi.string()
    .valid(
      'pending',
      'confirmed',
      'preparing',
      'out_for_delivery',
      'delivered',
      'cancelled'
    )
    .required()
    .messages({
      'any.only': 'Status must be one of: pending, confirmed, preparing, out_for_delivery, delivered, cancelled',
    }),
});
export const orderPaymentSchema = Joi.object({
  paymentMethodId: Joi.string().pattern(/^pm_[a-zA-Z0-9_]+$/).required(),
}).required();
