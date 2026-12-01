import Joi from 'joi';
import models from '../../database/models/index.js';

const uuid = Joi.string().uuid().required();

// Management routes require current database ownership, not only JWT claims.
// Super-admin access must be implemented explicitly in separate admin routes.
export default async function authorizeStoreOwner(req, res, next) {
  const identity = req.user;
  const deny = () => res.status(403).json({
    success: false,
    data: null,
    code: 'store_owner_required',
    error: 'Store owner access required',
  });

  if (!identity || identity.role !== 'store_owner'
    || uuid.validate(identity.user_id).error || uuid.validate(identity.tenant_id).error) {
    return deny();
  }

  try {
    const owner = await models.User.findOne({
      where: { id: identity.user_id, tenant_id: identity.tenant_id, role: 'store_owner' },
      attributes: ['id', 'tenant_id', 'role'],
      include: [{
        model: models.Tenant,
        as: 'tenant',
        attributes: ['id', 'owner_id'],
        where: { id: identity.tenant_id, owner_id: identity.user_id },
        required: true,
      }],
    });

    if (!owner) return deny();
    return next();
  } catch (error) {
    console.error('Store ownership verification failed', { type: error.name });
    return res.status(503).json({
      success: false,
      data: null,
      code: 'store_authorization_unavailable',
      error: 'Store ownership could not be verified. Please try again.',
    });
  }
}
