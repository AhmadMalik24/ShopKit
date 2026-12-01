const DAY = 86400000;
const invalid = message => Object.assign(new Error(message), { status: 400, code: 'invalid_dashboard_query' });
export function dashboardRange(query = {}, now = new Date()) {
  const aliases = { week: 'week', month: 'month', year: 'year', 'this year': 'year', 'last 90 days': '90days', '90days': '90days' };
  if (query.range !== undefined && typeof query.range !== 'string') throw invalid('range must be week, month, 90days or year.');
  const range = aliases[(query.range ?? 'month').toLowerCase()];
  if (!range) throw invalid('range must be week, month, 90days or year.');
  const timezone = query.timezone ?? 'UTC';
  if (typeof timezone !== 'string' || timezone.length > 100) throw invalid('timezone must be an IANA time zone.');
  let parts;
  try { parts = new Intl.DateTimeFormat('en-US', {timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now); }
  catch { throw invalid('timezone must be an IANA time zone.'); }
  const part = name => parts.find(p=>p.type===name).value;
  const today = `${part('year')}-${part('month')}-${part('day')}`;
  const end = new Date(today+'T00:00:00Z');
  const start = new Date(end);
  if (range === 'year') start.setUTCMonth(0,1);
  else start.setUTCDate(start.getUTCDate() - ({week:6,month:29,'90days':89}[range]));
  const month = query.month ?? today.slice(0,7);
  if (typeof month !== 'string' || !/^(20\d{2})-(0[1-9]|1[0-2])$/.test(month)) throw invalid('month must be YYYY-MM, between 2000 and 2099.');
  const days = Math.round((end-start)/DAY)+1;
  return { range, timezone, asOf:now.toISOString(), startDate:start.toISOString().slice(0,10), endDate:today,
    previousStartDate:new Date(start-days*DAY).toISOString().slice(0,10), days, month };
}
