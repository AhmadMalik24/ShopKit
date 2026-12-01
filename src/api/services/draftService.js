import { createHash } from 'node:crypto';
import models, { sequelize } from '../../database/models/index.js';
import { assertFeature } from '../../utils/subscriptionAccess.js';
import { billingError } from '../../config/billing.js';
import { draftSaveSchema, DRAFT_MAX_BYTES } from '../validations/draftValidation.js';
const { Tenant, Block, StoreDraft, StoreDraftSave } = models;
function stable(value, depth = 0) {
  if (depth > 40) throw billingError('Draft nesting exceeds 40 levels', 'draft_too_complex', 400);
  if (Array.isArray(value)) return value.map(v => stable(v, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k], depth + 1)]));
  return value;
}
function merge(base, patch) {
  const object = value => value && typeof value === 'object' && !Array.isArray(value);
  if (!object(patch)) return patch;
  const previous = object(base) ? base : {};
  return Object.fromEntries([...new Set([...Object.keys(previous), ...Object.keys(patch)])].map(key =>
    [key, Object.hasOwn(patch, key) ? merge(previous[key], patch[key]) : previous[key]]));
}
function limited(value) {
  const text = JSON.stringify(stable(value));
  if (Buffer.byteLength(text) > DRAFT_MAX_BYTES) throw billingError('Draft exceeds 256 KiB', 'draft_payload_too_large', 413);
  return text;
}
// UUIDv5 in the tenant namespace: the same stable client ID always maps to the same new draft block.
function draftId(tenantId, clientId) {
  const bytes = createHash('sha1').update(Buffer.from(tenantId.replaceAll('-', ''), 'hex')).update(clientId).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 80;bytes[8] = (bytes[8] & 63) | 128;
  const h = bytes.toString('hex');return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
}
function view(row) { return { revision: row.revision, blocks: row.blocks, pageMetadata: row.page_metadata, updatedAt: row.updatedAt, published: false }; }
async function lockDraft(tenantId, transaction) {
  const tenant = await Tenant.findByPk(tenantId, { transaction, lock: transaction.LOCK.UPDATE });
  if (!tenant) throw billingError('Store not found', 'store_not_found', 404);
  assertFeature(tenant, 'canUseWorkspace');
  let draft = await StoreDraft.findByPk(tenantId, { transaction, lock: transaction.LOCK.UPDATE });
  if (!draft) {
    const live = await Block.findAll({ where: { tenant_id: tenantId }, order: [['position', 'ASC'], ['id', 'ASC']], transaction });
    const blocks = live.map((b, position) => ({ id: b.id, clientId: b.id, type: b.type, position,
      config: b.config || {}, styles: b.styles || {}, animation: b.animation || {}, is_visible: b.is_visible }));
    limited({ blocks });
    draft = await StoreDraft.create({ tenant_id: tenantId, blocks, page_metadata: {}, revision: 0 }, { transaction });
  }
  return draft;
}
export const getDraft = tenantId => sequelize.transaction(async transaction => view(await lockDraft(tenantId, transaction)));
export async function saveDraft(tenantId, input, key) {
  if (!key || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) throw billingError('A stable Idempotency-Key of 8–100 characters is required', 'idempotency_key_required', 400);
  const validated = draftSaveSchema.validate(input, { abortEarly: false, convert: true });
  if (validated.error) throw billingError(validated.error.details.map(d => d.message).join(', '), 'invalid_draft', 400);
  const data = validated.value;
  const fingerprint = createHash('sha256').update(limited(data)).digest('hex');
  return sequelize.transaction(async transaction => {
    const draft = await lockDraft(tenantId, transaction);
    const receipt = await StoreDraftSave.findOne({ where: { tenant_id: tenantId, request_key: key }, transaction });
    if (receipt) {
      if (receipt.fingerprint !== fingerprint) throw billingError('Idempotency key was used for a different draft payload', 'idempotency_key_conflict');
      return { draft: view(draft), savedRevision: receipt.saved_revision, idMap: receipt.id_map, idempotencyReplayed: true };
    }
    if (data.revision !== draft.revision) {
      const error = billingError('Draft changed. Fetch the current draft and merge before saving with a new operation key.', 'draft_revision_conflict');
      error.publicData = { currentRevision: draft.revision };throw error;
    }
    const ids = data.blocks.map(b => b.id).filter(Boolean);
    if (new Set(ids).size !== ids.length) throw billingError('A persisted block cannot appear twice', 'duplicate_draft_block', 400);
    const live = ids.length ? await Block.findAll({ where: { id: ids, tenant_id: tenantId }, transaction }) : [];
    const byId = new Map([...live.map(b => [b.id, b.toJSON()]), ...draft.blocks.map(b => [b.id, b])]);
    const byClient = new Map(draft.blocks.map(b => [b.clientId, b]));
    const blocks = data.blocks.map((item, position) => {
      if (item.position !== undefined && item.position !== position) throw billingError('Block position must match array order', 'invalid_draft_order', 400);
      const known = byClient.get(item.clientId);
      if (item.id && known && item.id !== known.id) throw billingError('Client ID was bound to another block', 'draft_client_id_conflict', 400);
      const id = item.id || known?.id || draftId(tenantId, item.clientId);
      const base = byId.get(id);
      if (item.id && !base && item.id !== draftId(tenantId, item.clientId)) throw billingError('Block ID is not owned by this draft/store', 'draft_block_not_owned', 403);
      const type = item.type || base?.type;
      if (!type) throw billingError('New draft blocks require a type', 'draft_block_type_required', 400);
      return { id, clientId: item.clientId, type, position,
        config: merge(base?.config || {}, item.config || {}), styles: merge(base?.styles || {}, item.styles || {}),
        animation: merge(base?.animation || { type: 'fadeIn', duration: 600, delay: 0 }, item.animation || {}),
        is_visible: item.is_visible ?? base?.is_visible ?? true };
    });
    if (new Set(blocks.map(b => b.id)).size !== blocks.length) throw billingError('Two client IDs refer to the same persisted block', 'duplicate_draft_block', 400);
    const pageMetadata = merge(draft.page_metadata, data.pageMetadata || {});
    limited({ blocks, pageMetadata });
    await draft.update({ blocks, page_metadata: pageMetadata, revision: draft.revision + 1 }, { transaction });
    const idMap = Object.fromEntries(blocks.map(b => [b.clientId, b.id]));
    await StoreDraftSave.create({ tenant_id: tenantId, request_key: key, fingerprint, saved_revision: draft.revision, id_map: idMap }, { transaction });
    return { draft: view(draft), savedRevision: draft.revision, idMap, idempotencyReplayed: false };
  });
}
