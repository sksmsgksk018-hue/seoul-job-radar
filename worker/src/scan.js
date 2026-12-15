import { SOURCES } from './sources/index.js';
import { evaluate, contentHash, fingerprintOf, kstDate, PAY_LABEL, isSameJob } from './rules.js';
import { jobMessage, enqueue, flush } from './notify.js';
import { getSettings } from './settings.js';

const J = JSON.stringify;
const COLS = ['id','source','ext_id','title','company','category','address','lat','lng','travel_min','work_date','start_time','end_time','pay_text','pay_amount','pay_unit','pay_timing','phone','apply_url','apply_methods','status','flags','fingerprint','score','matched','reject_reason','content_hash'];

// 중복 실행 방지: kv 락(만료 55초)
export async function acquireLock(db, nowMs, ttl = 55e3) {
  await db.prepare(`INSERT OR IGNORE INTO kv(k,v) VALUES('lock','0')`).run();
  const r = await db.prepare(`UPDATE kv SET v=? WHERE k='lock' AND CAST(v AS INTEGER)<?`).bind(String(nowMs + ttl), nowMs).run();
  return (r.meta?.changes ?? r.changes ?? 0) > 0;
}
const setKv = (db, k, v) => db.prepare(`INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`).bind(k, String(v));

function diffSummary(o, n) {
  const d = [];
  if (o.pay_text !== n.pay_text) d.push(`급여 ${o.pay_text || '?'}→${n.pay_text || '?'}`);
  if (o.pay_timing !== n.pay_timing) d.push(`지급 ${PAY_LABEL[o.pay_timing]}→${PAY_LABEL[n.pay_timing]}`);
  if (o.work_date !== n.work_date) d.push(`날짜 ${o.work_date || '?'}→${n.work_date || '?'}`);
  if (o.start_time !== n.start_time || o.end_time !== n.end_time) d.push('시간 변경');
  if (o.status !== n.status) d.push(`상태 ${o.status}→${n.status}`);
  if (o.title !== n.title) d.push('제목 변경');
  return d.join(', ') || '내용 변경';
}

// 수집된 공고를 DB에 반영하고 신규/변경/재모집 알림을 큐에 넣는다.
export async function ingest(env, jobs, settings, nowMs) {
  const db = env.DB;
  if (!jobs.length) return { added: 0, changed: 0 };
  const ids = jobs.map((j) => j.id);
  const old = new Map();
  for (let i = 0; i < ids.length; i += 90) {
    const part = ids.slice(i, i + 90);
    const { results } = await db.prepare(`SELECT * FROM jobs WHERE id IN (${part.map(() => '?').join(',')})`).bind(...part).all();
    results.forEach((r) => old.set(r.id, r));
  }
  const fps = [...new Set(jobs.map(fingerprintOf).filter(Boolean))];
  const fpOwner = new Map();
  for (let i = 0; i < fps.length; i += 90) {
    const part = fps.slice(i, i + 90);
    const { results } = await db.prepare(`SELECT id,fingerprint FROM jobs WHERE fingerprint IN (${part.map(() => '?').join(',')}) ORDER BY first_seen`).bind(...part).all();
    results.forEach((r) => { if (!fpOwner.has(r.fingerprint)) fpOwner.set(r.fingerprint, r.id); });
  }
  // 다른 사이트의 열린 공고(교차 중복 후보). 더 먼저 발견된 쪽을 대표로 삼는다.
  const { results: others } = await db.prepare(
    `SELECT id,source,title,company,lat,lng,work_date,start_time,pay_amount,pay_unit,first_seen FROM jobs WHERE status='open' AND duplicate_of IS NULL AND source NOT IN (${[...new Set(jobs.map((j) => j.source))].map(() => '?').join(',')})`
  ).bind(...new Set(jobs.map((j) => j.source))).all();
  const stmts = [], notes = []; let added = 0, changed = 0, merged = 0;
  const latest = kstDate(nowMs, settings.daysAhead);
  for (const j of jobs) {
    j.fingerprint = fingerprintOf(j);
    const ev = evaluate(j, settings, nowMs);
    j.flags = ev.flags; j.score = ev.score; j.matched = ev.matched; j.reject_reason = ev.reason;
    j.content_hash = contentHash(j);
    const o = old.get(j.id);
    let dupOf = null;
    if (j.fingerprint) { const own = fpOwner.get(j.fingerprint); if (own && own !== j.id) dupOf = own; else if (!own) fpOwner.set(j.fingerprint, j.id); }
    if (!dupOf) {
      const mine = o?.first_seen ?? nowMs;
      const twin = others.find((e) => e.first_seen <= mine && isSameJob(j, e));
      if (twin) dupOf = twin.id;
    }
    if (dupOf && !o?.duplicate_of) merged++;
    const inWindow = !j.work_date || j.work_date <= latest;
    const notifiable = ev.matched && !dupOf && inWindow;
    const row = { ...j, apply_methods: J(j.apply_methods || []), flags: J(j.flags) };
    if (!o) {
      added++;
      stmts.push(db.prepare(`INSERT INTO jobs(${COLS.join(',')},duplicate_of,first_seen,last_seen,last_checked) VALUES(${COLS.map(() => '?').join(',')},?,?,?,?)`)
        .bind(...COLS.map((c) => row[c] ?? null), dupOf, nowMs, nowMs, nowMs));
      if (notifiable) notes.push({ key: `new:${j.id}`, kind: 'new', body: jobMessage(j, 'new'), url: j.apply_url });
    } else {
      const changedNow = o.content_hash !== j.content_hash;
      const wasNotified = o.matched && !o.duplicate_of;
      stmts.push(db.prepare(`UPDATE jobs SET ${COLS.filter((c) => c !== 'id').map((c) => c + '=?').join(',')},duplicate_of=?,last_seen=? WHERE id=?`)
        .bind(...COLS.filter((c) => c !== 'id').map((c) => row[c] ?? null), dupOf, nowMs, j.id));
      if (changedNow) changed++;
      if (notifiable) {
        if (o.status !== 'open' && j.status === 'open') notes.push({ key: `reopen:${j.id}:${j.content_hash.length}:${nowMs / 36e5 | 0}`, kind: 'reopened', body: jobMessage(j, 'reopened'), url: j.apply_url });
        else if (!wasNotified) notes.push({ key: `new:${j.id}`, kind: 'new', body: jobMessage(j, 'new'), url: j.apply_url });
        else if (changedNow) notes.push({ key: `chg:${j.id}:${hash(j.content_hash)}`, kind: 'changed', body: jobMessage(j, 'changed', diffSummary(o, j)), url: j.apply_url });
      }
    }
  }
  for (let i = 0; i < stmts.length; i += 40) await db.batch(stmts.slice(i, i + 40));
  await enqueue(db, notes, nowMs);
  return { added, changed, merged, notified: notes.length };
}
export function hash(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); }

async function recordSource(db, name, nowMs, ok, count, err) {
  await db.prepare(`INSERT INTO source_status(source,last_run,last_ok,last_error,consecutive_failures,last_count) VALUES(?,?,?,?,?,?)
    ON CONFLICT(source) DO UPDATE SET last_run=excluded.last_run,
      last_ok=CASE WHEN ?7=1 THEN excluded.last_run ELSE source_status.last_ok END,
      last_error=excluded.last_error,
      consecutive_failures=CASE WHEN ?7=1 THEN 0 ELSE source_status.consecutive_failures+1 END,
      last_count=CASE WHEN ?7=1 THEN excluded.last_count ELSE source_status.last_count END,
      alerted=CASE WHEN ?7=1 THEN 0 ELSE source_status.alerted END`)
    .bind(name, nowMs, ok ? nowMs : null, ok ? null : err, ok ? 0 : 1, count, ok ? 1 : 0).run();
}

// 상세 페이지로 열려있는 후보 공고 재확인(마감/지급일). 호출당 최대 N개.
export async function recheckOpen(env, nowMs, fetchImpl, n = 4) {
  const { results } = await env.DB.prepare(
    `SELECT * FROM jobs WHERE status='open' AND matched=1 AND source IN ('albamon','alba') AND COALESCE(last_checked,0)<? ORDER BY COALESCE(last_checked,0) LIMIT ?`
  ).bind(nowMs - 10 * 60e3, n).all();
  const st = [];
  for (const j of results) {
    try {
      const p = await SOURCES.find((s) => s.name === j.source).recheck(j, { fetchImpl });
      const sets = ['last_checked=?'], vals = [nowMs];
      for (const k of ['status', 'pay_timing']) if (p[k] && p[k] !== j[k]) { sets.push(k + '=?'); vals.push(p[k]); }
      st.push(env.DB.prepare(`UPDATE jobs SET ${sets.join(',')} WHERE id=?`).bind(...vals, j.id));
      if (p.status === 'closed') await enqueue(env.DB, [{ key: `closed:${j.id}`, kind: 'closed', body: `❌ 마감/삭제됨\n<b>${j.title}</b>`, url: null }], nowMs).catch(() => {});
    } catch { st.push(env.DB.prepare(`UPDATE jobs SET last_checked=? WHERE id=?`).bind(nowMs, j.id)); }
  }
  if (st.length) await env.DB.batch(st);
}

export async function housekeeping(env, settings, nowMs) {
  const db = env.DB, today = kstDate(nowMs), stmts = [], notes = [];
  // 근무일이 지난 공고는 마감 처리, 2일 이상 안 보인 공고(스캔 범위 한계)는 보류 표시만
  stmts.push(db.prepare(`UPDATE jobs SET status='closed' WHERE status='open' AND work_date IS NOT NULL AND work_date<?`).bind(today));
  // 응답 대기 알림
  const { results: waiting } = await db.prepare(
    `SELECT a.*, j.title FROM applications a JOIN jobs j ON j.id=a.job_id WHERE a.status IN ('applied','waiting') AND a.remind_sent=0 AND a.applied_at<?`
  ).bind(nowMs - settings.responseWaitMin * 60e3).all();
  for (const a of waiting) {
    notes.push({ key: `wait:${a.id}`, kind: 'wait', body: `⏳ 지원 후 ${settings.responseWaitMin}분 이상 응답 없음\n<b>${a.title}</b>\n전화/문자로 확인해 보세요.`, url: null });
    stmts.push(db.prepare(`UPDATE applications SET remind_sent=1 WHERE id=?`).bind(a.id));
  }
  // 출근 전 알림 (확정 건만)
  const { results: conf } = await db.prepare(
    `SELECT a.*, j.title, j.address FROM applications a JOIN jobs j ON j.id=a.job_id WHERE a.status='confirmed' AND a.pre_remind_sent=0 AND a.work_date IN (?,?)`
  ).bind(today, kstDate(nowMs, 1)).all();
  const k = new Date(nowMs + 9 * 3600e3);
  for (const a of conf) {
    if (!a.start_time) continue;
    const [h, m] = a.start_time.split(':').map(Number);
    const startMs = Date.parse(`${a.work_date}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+09:00`);
    if (startMs - nowMs <= settings.preShiftMin * 60e3 && startMs > nowMs - 3600e3) {
      notes.push({ key: `pre:${a.id}`, kind: 'pre', body: `⏰ 출근 알림 ${a.start_time}\n<b>${a.title}</b>\n📍 ${a.address || '장소 확인'}`, url: null });
      stmts.push(db.prepare(`UPDATE applications SET pre_remind_sent=1 WHERE id=?`).bind(a.id));
    }
  }
  // 종료된 확정 근무 -> 근무 완료
  stmts.push(db.prepare(`UPDATE applications SET status='done',updated_at=? WHERE status='confirmed' AND work_date<?`).bind(nowMs, today));
  // 소스 장애 알림(연속 5회 실패, 1회만)
  const { results: bad } = await db.prepare(`SELECT * FROM source_status WHERE consecutive_failures>=5 AND alerted=0`).all();
  for (const s of bad) {
    notes.push({ key: `srcfail:${s.source}:${nowMs / 36e5 | 0}`, kind: 'health', body: `🚨 수집 장애: ${s.source}\n연속 ${s.consecutive_failures}회 실패\n원인: ${s.last_error}`, url: null });
    stmts.push(db.prepare(`UPDATE source_status SET alerted=1 WHERE source=?`).bind(s.source));
  }
  // 알림 전송 실패 누적 감지
  const f = await db.prepare(`SELECT COUNT(*) c FROM notifications WHERE status='failed' AND created_at>?`).bind(nowMs - 864e5).first();
  await db.batch(stmts);
  await enqueue(db, notes, nowMs);
  return { failedNotifications: f?.c || 0 };
}

export async function runTick(env, { fetchImpl = fetch, nowMs = Date.now(), force = false } = {}) {
  const db = env.DB;
  if (!(await acquireLock(db, nowMs))) return { skipped: 'locked' };
  const settings = await getSettings(db);
  const tickRow = await db.prepare(`SELECT v FROM kv WHERE k='tick'`).first();
  const tick = (parseInt(tickRow?.v || '0', 10) || 0) + 1;
  const summary = { tick, sources: {} };
  for (const s of SOURCES) {
    if (s.needsKey && !env[s.needsKey]) {
      await db.prepare(`INSERT INTO source_status(source,last_run,last_error) VALUES(?,?,?) ON CONFLICT(source) DO UPDATE SET last_run=excluded.last_run,last_error=excluded.last_error`)
        .bind(s.name, nowMs, `미구성(${s.needsKey} 필요)`).run();
      summary.sources[s.name] = 'unconfigured'; continue;
    }
    try {
      const { jobs, warnings } = await s.fetchJobs({ settings, tick, fetchImpl, nowMs, env });
      const r = await ingest(env, jobs, settings, nowMs);
      await recordSource(db, s.name, nowMs, true, jobs.length, null);
      summary.sources[s.name] = { count: jobs.length, ...r, warnings };
    } catch (e) {
      await recordSource(db, s.name, nowMs, false, 0, String(e.message || e).slice(0, 300));
      summary.sources[s.name] = { error: String(e.message || e) };
    }
  }
  try { await recheckOpen(env, nowMs, fetchImpl); } catch (e) { summary.recheckError = String(e); }
  summary.house = await housekeeping(env, settings, nowMs);
  summary.notify = settings.notify ? await flush(env, nowMs, fetchImpl) : { sent: 0, paused: true };
  await db.batch([setKv(db, 'tick', tick), setKv(db, 'last_tick', nowMs), setKv(db, 'lock', 0)]);
  return summary;
}
