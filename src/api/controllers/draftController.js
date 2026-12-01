import * as service from '../services/draftService.js';
const run = fn => async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { return res.json({ success: true, data: await fn(req), error: null }); }
  catch (error) {
    const rejected = [400, 403, 404, 409, 413].includes(error.status);
    if (!rejected) console.error('Draft operation failed', { type: error.name });
    return res.status(rejected ? error.status : 500).json({ success: false, data: error.publicData || null,
      code: rejected ? error.code : 'draft_save_failed', error: rejected ? error.message : 'Draft could not be saved. Retry with the same operation key.' });
  }
};
export const get = run(req => service.getDraft(req.user.tenant_id));
export const save = run(req => service.saveDraft(req.user.tenant_id, req.body, req.get('Idempotency-Key')));
