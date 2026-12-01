import * as draft from '../../controllers/draftController.js';
import { draftSaveLimiter } from '../../middleware/rateLimiter.js';
import { requireFeature } from '../../middleware/subscription.js';
// src/api/routes/v1/blockRoutes.js
import express from 'express';
import authenticate from '../../middleware/authenticate.js';
import authorizeStoreOwner from '../../middleware/authorize.js';
import validate from '../../middleware/validate.js';
import * as blockController from '../../controllers/blockController.js';
import {
  createBlockSchema,
  updateBlockSchema,
  reorderBlocksSchema,
} from '../../validations/blockValidation.js';

const router = express.Router();

// Every route here requires a current store owner
router.use(authenticate, authorizeStoreOwner, requireFeature('canUseWorkspace'));

router.get('/draft', draft.get);
router.put('/draft', draftSaveLimiter, draft.save);

router.get('/', blockController.listBlocks);
router.get('/:id', blockController.getBlock);
router.post('/', validate(createBlockSchema), blockController.createBlock);
router.put('/reorder', validate(reorderBlocksSchema), blockController.reorderBlocks);
router.put('/:id', validate(updateBlockSchema), blockController.updateBlock);
router.delete('/:id', blockController.deleteBlock);

export default router;