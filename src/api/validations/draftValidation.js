import Joi from 'joi';
export const DRAFT_MAX_BYTES = 256 * 1024;
export const draftSaveSchema = Joi.object({
  revision: Joi.number().integer().min(0).max(2147483646).required(),
  blocks: Joi.array().max(200).items(Joi.object({
    clientId: Joi.string().pattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/).required(),
    id: Joi.string().uuid().lowercase(),
    type: Joi.string().valid('hero', 'products', 'about', 'testimonials', 'contact', 'footer', 'gallery', 'cta'),
    position: Joi.number().integer().min(0),
    config: Joi.object().unknown(true), styles: Joi.object().unknown(true), animation: Joi.object().unknown(true),
    is_visible: Joi.boolean(),
  }).unknown(false)).unique('clientId').required(),
  pageMetadata: Joi.object().unknown(true),
}).unknown(false).required();
