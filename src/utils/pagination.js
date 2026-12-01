// Explicit opt-in preserves existing clients that aggregate complete lists.
export function parsePagination(query = {}) {
  if (query.limit === undefined && query.offset === undefined) return null;
  const number = (value, fallback, min, max) => {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)) throw invalid();
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < min || n > max) throw invalid();
    return n;
  };
  return { limit: number(query.limit, 5, 1, 100), offset: number(query.offset, 0, 0, 1000000) };
}
function invalid() { return Object.assign(new Error('limit must be an integer from 1 to 100; offset must be an integer from 0 to 1000000.'), { status: 400, code: 'invalid_pagination' }); }
export function pageOptions(page) { return page ? { limit: page.limit + 1, offset: page.offset } : {}; }
export function pageEnvelope(rows, page) {
  if (!page) return { success: true, data: rows, error: null };
  const hasMore = rows.length > page.limit;
  const data = rows.slice(0, page.limit);
  return { success: true, data, error: null, pagination: { ...page, count: data.length, hasMore, nextOffset: hasMore ? page.offset + data.length : null } };
}
