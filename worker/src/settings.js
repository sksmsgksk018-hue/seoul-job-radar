import { DEFAULT_SETTINGS } from './rules.js';
export async function getSettings(db) {
  const r = await db.prepare(`SELECT v FROM kv WHERE k='settings'`).first();
  let saved = {};
  try { saved = r ? JSON.parse(r.v) : {}; } catch {}
  return { ...DEFAULT_SETTINGS, ...saved, origin: { ...DEFAULT_SETTINGS.origin, ...(saved.origin || {}) }, profile: { ...DEFAULT_SETTINGS.profile, ...(saved.profile || {}) } };
}
export async function putSettings(db, patch) {
  const cur = await getSettings(db);
  const next = { ...cur, ...patch };
  const num = (v, d) => (Number.isFinite(+v) ? +v : d);
  next.maxTravelMin = num(next.maxTravelMin, 40); next.maxPayDays = num(next.maxPayDays, 3);
  next.daysAhead = num(next.daysAhead, 2); next.responseWaitMin = num(next.responseWaitMin, 30); next.preShiftMin = num(next.preShiftMin, 90);
  for (const k of ['includeKeywords', 'excludeKeywords', 'scanAreas']) if (!Array.isArray(next[k])) next[k] = cur[k];
  await db.prepare(`INSERT INTO kv(k,v) VALUES('settings',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`).bind(JSON.stringify(next)).run();
  return next;
}
