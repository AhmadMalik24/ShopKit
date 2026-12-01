import { requireFeature } from '../../middleware/subscription.js';
// src/api/routes/v1/tenantRoutes.js
import express from 'express';
import authenticate from '../../middleware/authenticate.js';
import authorizeStoreOwner from '../../middleware/authorize.js';
import validate from '../../middleware/validate.js';
import * as tenantController from '../../controllers/tenantController.js';
import * as templateController from '../../controllers/templateController.js';
import {
  updateTenantSchema,
  updateDomainSchema,
} from '../../validations/tenantValidation.js';

const router = express.Router();

// All routes require a current store owner
router.use(authenticate, authorizeStoreOwner);

// Get current tenant
router.get('/me', tenantController.getMyTenant);

// Update tenant branding/info
router.put('/me', requireFeature('canManageStoreSettings'), validate(updateTenantSchema), tenantController.updateMyTenant);

// Apply a template (already existed)
router.post('/me/apply-template', requireFeature('canManageStoreSettings'), templateController.applyTemplate);

// Connect/remove custom domain
router.post('/me/domain', requireFeature('canUseCustomDomain'), validate(updateDomainSchema), tenantController.updateMyDomain);
router.delete('/me/domain', tenantController.removeMyDomain);

export default router;