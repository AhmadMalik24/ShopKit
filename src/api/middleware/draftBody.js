import express from 'express';
export const draftJson = express.json({ limit: '256kb' });
export function draftJsonError(error, req, res, next) {
  if (!error) return next();
  const large = error.type === 'entity.too.large';
  return res.status(large ? 413 : 400).json({ success: false, data: null,
    code: large ? 'draft_payload_too_large' : 'invalid_draft_json', error: 'Invalid or oversized draft JSON.' });
}
