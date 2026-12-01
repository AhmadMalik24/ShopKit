import models from '../../database/models/index.js';
import { assertFeature } from '../../utils/subscriptionAccess.js';
export function requireFeature(feature, publicStore = false) {
  return async (req, res, next) => {
    try {
      const tenant = await models.Tenant.findByPk(publicStore ? req.tenant.id : req.user.tenant_id);
      if (!tenant) return res.status(404).json({ success: false, data: null, error: 'Store not found' });
      req.subscription = assertFeature(tenant, feature);
      return next();
    } catch (error) {
      return res.status(error.status === 403 ? 403 : 503).json({ success: false, data: null,
        code: error.status === 403 ? error.code : 'subscription_verification_unavailable',
        error: error.status === 403 ? error.message : 'Subscription access could not be verified. Please retry.' });
    }
  };
}
