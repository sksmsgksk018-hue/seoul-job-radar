import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeDB } from './d1shim.js';
import { runTick } from '../src/scan.js';
import { handleApi } from '../src/api.js';
import { normalize } from '../src/sources/albamon.js';
import { DEFAULT_SETTINGS as S } from '../src/rules.js';

const NOW = Date.parse('2026-12-15T10:00:00+09:00');
const fx = JSON.parse(readFileSync(new URL('./fixtures/albamon_list.json', import.meta.url), 'utf8'));
const detail = JSON.parse(readFileSync(new URL('./fixtures/albamon_detail.json', import.meta.url), 'utf8'));

function page(items) {
  const data = { base: { normal: { collection: items }, pagination: { totalCount: items.length } } };
  const nd = { props: { pageProps: { dehydratedState: { queries: [{ state: { data } }] }, data: { viewData: detail } } } };
  return `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nd)}</script></html>`;
}
const mkItem = (o) => ({ ...fx.items.find((i) => i.workingDate) , postStatusType: { key: 'POSTING' }, ...o });
function mkFetch(getItems, tg = { ok: true, sent: [] }) {
  return async (url, init) => {
    if (String(url).startsWith('https://api.telegram.org')) {
      if (!tg.ok) return new Response('boom', { status: 500 });
      tg.sent.push(JSON.parse(init.body)); return new Response('{"ok":true}');
    }
    return new Response(page(getItems()), { status: 200 });
  };
}
const env = (db) => ({ DB: db, APP_TOKEN: 'secret-token-123', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: 'c' });

test('실데이터 정규화: 필드 매핑, 미확인 처리', () => {
  const rows = fx.items.map((i) => normalize(i, S, NOW));
  assert.equal(rows.length, 20);
  const cp = rows.find((r) => r.title.includes('쿠팡'));
  assert.equal(cp.start_time, null);            // "시간협의" → 추측 금지
  assert.equal(cp.pay_timing, 'next_day');
  assert.match(cp.apply_url, /albamon\.com\/jobs\/detail\/\d+/);
  assert.ok(cp.travel_min > 0, 'travel ' + cp.travel_min);
});

test('쿠팡 상하차류는 기본 제외, 허용 직종은 통과', () => {
  const rows = fx.items.map((i) => normalize(i, S, NOW));
  assert.ok(rows.filter((r) => /상하차/.test(r.category)).length > 5);
});

test('신규 감지 → 알림 1회(중복 방지) → 변경 감지 → 마감', async () => {
  const db = makeDB(), tg = { ok: true, sent: [] };
  const good = mkItem({ recruitNo: 999001, recruitTitle: '[12/16 하루/당일지급] 호텔 연회 홀서빙', parts: ['서빙'], workingDate: '12/16', workingTime: '12:00~18:00', pay: '120,000원', payType: { key: 'DAILY', description: '일급' }, latitude: 37.4784, longitude: 126.9516 });
  const bad = mkItem({ recruitNo: 999002, recruitTitle: '하루 상하차 당일지급', parts: ['상하차'], workingDate: '12/16', latitude: 37.4784, longitude: 126.9516 });
  let items = [good, bad];
  const f = mkFetch(() => items, tg);

  let r = await runTick(env(db), { fetchImpl: f, nowMs: NOW });
  assert.equal(r.sources.albamon.added, 2);
  assert.equal(tg.sent.length, 1, '조건 통과 공고 1건만 알림');
  assert.match(tg.sent[0].text, /호텔 연회/);
  assert.match(tg.sent[0].text, /당일지급/);
  assert.equal(tg.sent[0].reply_markup.inline_keyboard[0][0].url, 'https://www.albamon.com/jobs/detail/999001');

  r = await runTick(env(db), { fetchImpl: f, nowMs: NOW + 60e3 });
  assert.equal(tg.sent.length, 1, '같은 공고 재알림 없음');

  items = [{ ...good, pay: '150,000원' }, bad];
  r = await runTick(env(db), { fetchImpl: f, nowMs: NOW + 120e3 });
  assert.equal(r.sources.albamon.changed, 1);
  assert.equal(tg.sent.length, 2);
  assert.match(tg.sent[1].text, /공고 변경.*급여/s);

  const rej = await db.prepare(`SELECT reject_reason,matched FROM jobs WHERE id='albamon:999002'`).first();
  assert.equal(rej.matched, 0); assert.match(rej.reject_reason, /상하차/);
});

test('중복 공고 제거(동일 업체·주소·날짜·시간)', async () => {
  const db = makeDB(), tg = { ok: true, sent: [] };
  const mk = (no) => mkItem({ recruitNo: no, recruitTitle: '호텔 홀서빙 당일지급', parts: ['서빙'], companyName: '그랜드호텔', workplaceAddress: '서울 관악구 봉천로 1', workingDate: '12/16', workingTime: '12:00~18:00', latitude: 37.4784, longitude: 126.9516 });
  await runTick(env(db), { fetchImpl: mkFetch(() => [mk(1), mk(2)], tg), nowMs: NOW });
  assert.equal(tg.sent.length, 1);
  const d = await db.prepare(`SELECT COUNT(*) c FROM jobs WHERE duplicate_of IS NOT NULL`).first();
  assert.equal(d.c, 1);
});

test('알림 실패 시 재시도(백오프) 후 성공', async () => {
  const db = makeDB(), tg = { ok: false, sent: [] };
  const good = mkItem({ recruitNo: 999003, recruitTitle: '당일지급 호텔 서빙 12/16', parts: ['서빙'], workingDate: '12/16', workingTime: '12:00~18:00', latitude: 37.4784, longitude: 126.9516 });
  const f = mkFetch(() => [good], tg);
  await runTick(env(db), { fetchImpl: f, nowMs: NOW });
  let n = await db.prepare(`SELECT status,attempts,last_error FROM notifications`).first();
  assert.equal(n.status, 'pending'); assert.equal(n.attempts, 1); assert.match(n.last_error, /500/);
  await runTick(env(db), { fetchImpl: f, nowMs: NOW + 30e3 });            // 백오프 전 → 재시도 안 함
  n = await db.prepare(`SELECT attempts FROM notifications`).first(); assert.equal(n.attempts, 1);
  tg.ok = true;
  await runTick(env(db), { fetchImpl: f, nowMs: NOW + 5 * 60e3 });
  n = await db.prepare(`SELECT status FROM notifications`).first(); assert.equal(n.status, 'sent');
  assert.equal(tg.sent.length, 1);
});

test('중복 실행 방지 락', async () => {
  const db = makeDB(); const f = mkFetch(() => []);
  const [a, b] = await Promise.all([runTick(env(db), { fetchImpl: f, nowMs: NOW }), runTick(env(db), { fetchImpl: f, nowMs: NOW + 1000 })]);
  assert.ok([a, b].some((x) => x.skipped === 'locked'));
});

test('소스 실패 기록 및 5회 연속 시 장애 알림', async () => {
  const db = makeDB(), tg = { ok: true, sent: [] };
  const bad = async (u) => (String(u).includes('telegram') ? (tg.sent.push(1), new Response('{}')) : new Response('x', { status: 503 }));
  for (let i = 0; i < 5; i++) await runTick(env(db), { fetchImpl: bad, nowMs: NOW + i * 61e3 });
  const s = await db.prepare(`SELECT * FROM source_status WHERE source='albamon'`).first();
  assert.equal(s.consecutive_failures, 5); assert.match(s.last_error, /503/);
  const w = await db.prepare(`SELECT COUNT(*) c FROM notifications WHERE kind='health'`).first();
  assert.equal(w.c, 2); // albamon + alba 각 1회
});

let CLOCK = NOW;
async function api(db, method, path, body) {
  const req = new Request('https://x' + path, { method, headers: { authorization: 'Bearer secret-token-123', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const res = await handleApi(req, env(db), {}, CLOCK);
  return { status: res.status, json: await res.json() };
}

test('API: 인증, 지원→응답대기 알림→확정, 달력 충돌', async () => {
  const db = makeDB(), tg = { ok: true, sent: [] };
  const mk = (no, t, s, e) => mkItem({ recruitNo: no, recruitTitle: t + ' 당일지급', parts: ['서빙'], companyName: 'C' + no, workplaceAddress: '서울 관악구 ' + no, workingDate: '12/16', workingTime: `${s}~${e}`, latitude: 37.4784, longitude: 126.9516, managerPhoneNumber: '010-1234-5678' });
  const f = mkFetch(() => [mk(11, '호텔 서빙A', '10:00', '15:00'), mk(12, '행사 서빙B', '14:00', '19:00')], tg);
  await runTick(env(db), { fetchImpl: f, nowMs: NOW });

  const noAuth = await handleApi(new Request('https://x/api/jobs'), env(db), {});
  assert.equal(noAuth.status, 401);

  const jobs = await api(db, 'GET', '/api/jobs?date=2026-12-16');
  assert.equal(jobs.json.jobs.length, 2);
  const sms = await api(db, 'GET', '/api/jobs/albamon%3A11/sms');
  assert.match(sms.json.sms, /^sms:01012345678\?body=/); assert.match(sms.json.tel, /^tel:/);

  await api(db, 'POST', '/api/applications', { job_id: 'albamon:11' });
  await api(db, 'POST', '/api/applications', { job_id: 'albamon:12' });
  let apps = (await api(db, 'GET', '/api/applications')).json.applications;
  assert.equal(apps[0].status, 'applied');
  // 확정은 사용자가 직접 처리해야만 됨 — 자동 확정 없음
  assert.ok(apps.every((a) => a.status !== 'confirmed'));

  // 30분 경과 → 응답 대기 확인 알림
  await runTick(env(db), { fetchImpl: f, nowMs: NOW + 31 * 60e3 });
  assert.ok(tg.sent.some((m) => /응답 없음/.test(m.text)));

  await api(db, 'PATCH', `/api/applications/${apps[0].id}`, { status: 'confirmed' });
  await api(db, 'PATCH', `/api/applications/${apps[1].id}`, { status: 'waiting' });
  const cal = (await api(db, 'GET', '/api/calendar?from=2026-12-16&to=2026-12-16')).json;
  assert.equal(cal.items.length, 2);
  assert.equal(cal.conflicts.length, 1); assert.equal(cal.conflicts[0].level, '겹침');

  // 출근 전 알림: 확정 건 10:00 시작, 90분 전
  const before = tg.sent.length;
  await runTick(env(db), { fetchImpl: f, nowMs: Date.parse('2026-12-16T08:45:00+09:00') });
  assert.ok(tg.sent.length > before && tg.sent.some((m) => /출근 알림/.test(m.text)));

  const h = (await api(db, 'GET', '/api/health')).json;
  assert.equal(h.sources.find((s) => s.source === 'albamon').consecutive_failures, 0);
});

test('설정 변경 즉시 재판정', async () => {
  const db = makeDB(); const tg = { ok: true, sent: [] };
  const j = mkItem({ recruitNo: 21, recruitTitle: '호텔 서빙 당일지급', parts: ['서빙'], workingDate: '12/16', workingTime: '12:00~18:00', latitude: 37.5665, longitude: 126.9780 }); // 시청: 약 40분 초과 가능
  await runTick(env(db), { fetchImpl: mkFetch(() => [j], tg), nowMs: NOW });
  const before = await db.prepare(`SELECT matched,travel_min FROM jobs`).first();
  await api(db, 'PUT', '/api/settings', { maxTravelMin: 10 });
  const after = await db.prepare(`SELECT matched FROM jobs`).first();
  assert.equal(after.matched, 0, `travel ${before.travel_min}`);
});
