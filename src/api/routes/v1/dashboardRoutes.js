import express from 'express';
import authenticate from '../../middleware/authenticate.js';
import authorizeStoreOwner from '../../middleware/authorize.js';
import { requireFeature } from '../../middleware/subscription.js';
import { uploadLimiter } from '../../middleware/rateLimiter.js';
import { dashboardSummary } from '../../services/dashboardService.js';
const router = express.Router();
router.use(authenticate,authorizeStoreOwner,requireFeature('canUseWorkspace'),uploadLimiter);
router.get('/summary',async (req,res)=>{
  try {
    const data=await dashboardSummary(req.user.tenant_id,req.query);
    res.set('Cache-Control','no-store').json({success:true,data,error:null});
  } catch(error) {
    if(error.status===400)return res.status(400).json({success:false,data:null,error:error.message,code:error.code});
    console.error('Dashboard summary failed',{type:error.name});
    res.status(503).json({success:false,data:null,error:'Dashboard summary is temporarily unavailable.',code:'dashboard_summary_unavailable'});
  }
});
export default router;
