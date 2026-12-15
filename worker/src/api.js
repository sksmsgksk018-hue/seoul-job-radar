import { getSettings, putSettings } from './settings.js';
import { evaluate, kstDate, overlap, PAY_LABEL } from './rules.js';
import { runTick } from './scan.js';
import { enqueue, flush } from './notify.js';

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const STATUSES = ['not_applied', 'applied', 'waiting', 'confirmed', 'rejected', 'cancelled', 'done'];
const parseJob = (r) => r && ({ ...r, apply_methods: JSON.parse(r.apply_methods || '[]'), flags: JSON.parse(r.flags || '[]') });

function authed(req, env) {
  if (!env.APP_TOKEN) return false;
  const t = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '') || new URL(req.url).searchParams.get('token');
  if (!t || t.length !== env.APP_TOKEN.length) return false;
  let d = 0; for (let i = 0; i < t.length; i++) d |= t.charCodeAt(i) ^ env.APP_TOKEN.charCodeAt(i);
  return d === 0;
}

export function smsText(job, profile) {
  const who = profile?.name ? `${profile.name}입니다. ` : '';
  const when = job.work_date ? `${job.work_date.slice(5).replace('-', '/')} ` : '';
  return `안녕하세요, 알바몬 "${job.title.slice(0, 40)}" 공고 보고 문의드립니다. ${who}${when}근무 지원 가능합니다. 아직 모집 중인지, 지급일(당일/익일) 확인 부탁드립니다.${profile?.note ? ' ' + profile.note : ''}`;
}

async function jobWithApp(db, id) {
  const j = await db.prepare(`SELECT * FROM jobs WHERE id=?`).bind(id).first();
  return j ? parseJob(j) : null;
}

export async function handleApi(req, env, ctx, nowMs = Date.now()) {
  const url = new URL(req.url), p = url.pathname, m = req.method;
  if (p === '/api/ping') return json({ ok: true });
  if (!authed(req, env)) return json({ error: 'unauthorized' }, 401);
  const db = env.DB, now = nowMs;
  try {
    if (p === '/api/jobs' && m === 'GET') {
      const date = url.searchParams.get('date'); // YYYY-MM-DD | unknown | all
      const all = url.searchParams.get('all') === '1';
      let q = `SELECT j.*, a.status AS app_status, a.id AS app_id FROM jobs j LEFT JOIN applications a ON a.job_id=j.id WHERE j.status='open' AND j.duplicate_of IS NULL`;
      const b = [];
      if (!all) q += ` AND j.matched=1`;
      if (date === 'unknown') q += ` AND j.work_date IS NULL`;
      else if (date && date !== 'all') { q += ` AND j.work_date=?`; b.push(date); }
      else q += ` AND (j.work_date IS NULL OR j.work_date>=?)`, b.push(kstDate(now));
      q += ` ORDER BY j.score DESC, j.first_seen DESC LIMIT 200`;
      const { results } = await db.prepare(q).bind(...b).all();
      let alts = [];
      if (results.length) {
        const ids = results.map((r) => r.id);
        alts = (await db.prepare(`SELECT duplicate_of,source,apply_url,phone FROM jobs WHERE status='open' AND duplicate_of IN (${ids.map(() => '?').join(',')})`).bind(...ids).all()).results;
      }
      return json({ jobs: results.map((r) => ({ ...parseJob(r), alt: alts.filter((a) => a.duplicate_of === r.id).map((a) => ({ source: a.source, apply_url: a.apply_url })) })), today: kstDate(now) });
    }
    let mm;
    if ((mm = p.match(/^\/api\/jobs\/([^/]+)\/sms$/))) {
      const j = await jobWithApp(db, decodeURIComponent(mm[1])); if (!j) return json({ error: 'not found' }, 404);
      const s = await getSettings(db);
      const text = smsText(j, s.profile);
      return json({ text, phone: j.phone, sms: j.phone ? `sms:${j.phone.replace(/[^\d+]/g, '')}?body=${encodeURIComponent(text)}` : null, tel: j.phone ? `tel:${j.phone.replace(/[^\d+]/g, '')}` : null, apply_url: j.apply_url });
    }
    // 지원 시작(사용자 승인 후 사용자가 직접 지원 페이지에서 제출). 여기서는 '지원 완료' 기록만.
    if (p === '/api/applications' && m === 'POST') {
      const b = await req.json(); const j = await jobWithApp(db, b.job_id);
      if (!j) return json({ error: 'job not found' }, 404);
      const st = STATUSES.includes(b.status) ? b.status : 'applied';
      await db.prepare(`INSERT INTO applications(job_id,status,applied_at,work_date,start_time,end_time,note,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(job_id) DO UPDATE SET status=excluded.status,applied_at=COALESCE(applications.applied_at,excluded.applied_at),updated_at=excluded.updated_at`)
        .bind(j.id, st, st === 'not_applied' ? null : now, j.work_date, j.start_time, j.end_time, b.note || null, now, now).run();
      return json({ ok: true });
    }
    if ((mm = p.match(/^\/api\/applications\/(\d+)$/)) && m === 'PATCH') {
      const b = await req.json(); const sets = ['updated_at=?'], v = [now];
      if (b.status) {
        if (!STATUSES.includes(b.status)) return json({ error: 'bad status' }, 400);
        sets.push('status=?'); v.push(b.status);
        if (b.status === 'confirmed') { sets.push('confirmed_at=?'); v.push(now); }          // 사용자가 직접 확정 처리한 경우에만
        if (['confirmed', 'rejected', 'cancelled'].includes(b.status)) { sets.push('responded_at=?'); v.push(now); }
        if (b.status === 'applied') { sets.push('applied_at=COALESCE(applied_at,?)'); v.push(now); }
      }
      for (const k of ['work_date', 'start_time', 'end_time', 'note']) if (k in b) { sets.push(k + '=?'); v.push(b[k] || null); }
      await db.prepare(`UPDATE applications SET ${sets.join(',')} WHERE id=?`).bind(...v, +mm[1]).run();
      return json({ ok: true });
    }
    if (p === '/api/applications' && m === 'GET') {
      const { results } = await db.prepare(`SELECT a.*, j.title,j.company,j.address,j.apply_url,j.phone,j.pay_text,j.pay_timing,j.status AS job_status FROM applications a JOIN jobs j ON j.id=a.job_id ORDER BY COALESCE(a.work_date,'9999'), a.start_time`).all();
      return json({ applications: results });
    }
    if (p === '/api/calendar' && m === 'GET') {
      const from = url.searchParams.get('from') || kstDate(now), to = url.searchParams.get('to') || kstDate(now, 30);
      const { results } = await db.prepare(`SELECT a.id,a.job_id,a.status,a.work_date,a.start_time,a.end_time,a.applied_at,j.title,j.address,j.pay_text,j.pay_timing,j.apply_url,j.phone FROM applications a JOIN jobs j ON j.id=a.job_id WHERE a.work_date BETWEEN ? AND ? AND a.status NOT IN ('not_applied') ORDER BY a.work_date,a.start_time`).bind(from, to).all();
      const active = results.filter((r) => ['applied', 'waiting', 'confirmed'].includes(r.status));
      const conflicts = [];
      for (let i = 0; i < active.length; i++) for (let k = i + 1; k < active.length; k++) {
        const o = overlap(active[i], active[k]);
        // 둘 다 미확정이면 어차피 하나만 가면 되므로 확정 포함 충돌만 경고
        if (o && (active[i].status === 'confirmed' || active[k].status === 'confirmed')) conflicts.push({ a: active[i].id, b: active[k].id, level: o === 'yes' ? '겹침' : '시간 미확인(겹칠 수 있음)' });
      }
      return json({ items: results, conflicts, from, to });
    }
    if (p === '/api/settings') {
      if (m === 'GET') return json(await getSettings(db));
      if (m === 'PUT') {
        const s = await putSettings(db, await req.json());
        // 조건 변경 즉시 재판정
        const { results } = await db.prepare(`SELECT * FROM jobs WHERE status='open'`).all();
        const st = results.map((r) => { const j = parseJob(r); const ev = evaluate({ ...j, overnight: j.end_time && j.start_time && j.end_time <= j.start_time }, s, now);
          return db.prepare(`UPDATE jobs SET matched=?,score=?,reject_reason=? WHERE id=?`).bind(ev.matched, ev.score, ev.reason, j.id); });
        for (let i = 0; i < st.length; i += 40) await db.batch(st.slice(i, i + 40));
        return json(s);
      }
    }
    if (p === '/api/health') {
      const [src, last, pend, failed, lastSent, counts] = await Promise.all([
        db.prepare(`SELECT * FROM source_status`).all(),
        db.prepare(`SELECT v FROM kv WHERE k='last_tick'`).first(),
        db.prepare(`SELECT COUNT(*) c FROM notifications WHERE status='pending'`).first(),
        db.prepare(`SELECT COUNT(*) c, MAX(last_error) e FROM notifications WHERE status='failed'`).first(),
        db.prepare(`SELECT MAX(sent_at) t FROM notifications WHERE status='sent'`).first(),
        db.prepare(`SELECT COUNT(*) total, SUM(matched=1 AND status='open') matched FROM jobs`).first(),
      ]);
      const lt = last ? +last.v : 0;
      return json({ now, last_tick: lt, scheduler_ok: lt > 0 && now - lt < 180e3, sources: src.results,
        notifications: { pending: pend.c, failed: failed.c, last_error: failed.e, last_sent: lastSent.t, telegram_configured: !!(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) }, jobs: counts });
    }
    if (p === '/api/scan' && m === 'POST') return json(await runTick(env, { nowMs: now }));
    if (p === '/api/test-notify' && m === 'POST') {
      await enqueue(db, [{ key: `test:${now}`, kind: 'test', body: '✅ 알바 에이전트 테스트 알림입니다.', url: null }], now);
      return json(await flush(env, now));
    }
    // 다른 경로(문자·카톡 등)에서 받은 공고 수동 등록
    if (p === '/api/jobs' && m === 'POST') {
      const b = await req.json(); if (!b.title) return json({ error: 'title required' }, 400);
      const id = `manual:${now}`;
      await db.prepare(`INSERT INTO jobs(id,source,ext_id,title,company,address,work_date,start_time,end_time,pay_text,pay_timing,phone,apply_url,status,matched,first_seen,last_seen) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'open',1,?,?)`)
        .bind(id, 'manual', String(now), b.title, b.company || null, b.address || null, b.work_date || null, b.start_time || null, b.end_time || null, b.pay_text || null, b.pay_timing || 'unknown', b.phone || null, b.apply_url || '', now, now).run();
      return json({ ok: true, id });
    }
    return json({ error: 'not found' }, 404);
  } catch (e) { return json({ error: String(e.message || e) }, 500); }
}
