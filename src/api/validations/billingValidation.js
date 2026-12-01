import Joi from 'joi';
export const billingCheckoutSchema = Joi.object({ plan: Joi.string().valid('growth_monthly', 'pro_monthly').required() }).required();
