import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseList, parseDetail, normalize, candidate } from '../src/sources/albacheon.js';
import { DEFAULT_SETTINGS as S, evaluate } from '../src/rules.js';
import { makeDB } from './d1shim.js';
import { runTick } from '../src/scan.js';

const NOW = Date.parse('2026-12-15T14:00:00+09:00');
const f = (n) => readFileSync(new URL('./fixtures/' + n, import.meta.url), 'utf8');

test('알바천국 목록 파싱(실제 페이지 발췌)', () => {
  const rows = parseList(f('alba_list.html'));
  assert.ok(rows.length >= 5);
  assert.ok(rows.every((r) => /^\d+$/.test(r.id) && r.title && r.local));
  assert.equal(new Set(rows.map((r) => r.id)).size, rows.length, '요약보기 행 중복 제거');
});

test('상세 파싱: 주소·좌표·시간·지급·지원방법, 날짜(월일)', () => {
  const d = parseDetail(f('alba_detail.html'));
  assert.equal(d.closed, false);
  assert.match(d.address, /경기 광주시/);          // 목록은 송파구였지만 실제 근무지는 경기 광주
  assert.ok(Math.abs(d.lat - 37.4133) < 0.001);
  assert.equal(d.timeText, '08:00~17:00'); assert.equal(d.unit, '일급'); assert.equal(d.amount, 130000);
  assert.deepEqual(d.methods.sort(), ['PHONE', 'SMS']);
  const j = normalize({ id: '148710915', title: 'x', company: '새영기업', time: '', pay: '' }, d, S, NOW);
  assert.equal(j.work_date, '2026-12-16'); assert.equal(j.pay_timing, 'same_day');
  assert.equal(j.phone, null);                     // 노출되지 않는 번호는 미확인
  assert.equal(j.apply_url, 'https://www.alba.co.kr/job/Detail?adid=148710915');
  assert.match(j.category, /상하차/);
  assert.match(evaluate(j, S, NOW).reason, /상하차|이동/);
});

test('삭제/마감 페이지는 closed', () => assert.equal(parseDetail(f('alba_closed.html')).closed, true));

test('후보 필터: 먼 구·제외 키워드 제외', () => {
  const row = (local, title = '홀서빙') => ({ local, title, company: 'A' });
  assert.equal(candidate(row('관악구 봉천동'), S), true);
  assert.equal(candidate(row('노원구 월계동'), S), false);
  assert.equal(candidate(row('경기 광주시'), S), false);
  assert.equal(candidate(row('관악구 봉천동', '상하차'), S), false);
});

test('파이프라인: 상세 확정 → 신규 알림, 기지 공고는 재조회 안 함', async () => {
  const db = makeDB(), sent = []; let detailCalls = 0;
  const listRows = ['<tr class="" data-imid=\'900001\'><td class=\'title\'><span class=\'company\'>그랜드호텔</span><span class=\'title\'>[12/16] 호텔 연회 홀서빙 당일지급</span></td><td class=\'local first\' scope=\'row\'>관악구 봉천동</td><td class=\'data\'>12:00~18:00</td><td class=\'pay\'><span>시급</span>12,000</td></tr>'];
  const detail = f('alba_detail.html').replace(/37\.\d+/, '37.4784').replace(/127\.\d+/, '126.9516').replace('경기 광주시 경충대로 2210', '서울 관악구 봉천로 1').replace('입출고·창고관리', '서빙').replace('상하차·소화물분류', '호텔').replace('상하차', '서빙').replace('냉동 식자재박스', '호텔 연회');
  const fetchImpl = async (u, init) => {
    u = String(u);
    if (u.includes('telegram')) { sent.push(JSON.parse(init.body)); return new Response('{}'); }
    if (u.includes('MainArea')) return new Response('<table>' + listRows.join(''));
    if (u.includes('/job/Detail')) { detailCalls++; return new Response(detail); }
    return new Response('', { status: 404 });
  };
  const env = { DB: db, TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: 'c' };
  const { albacheon } = await import('../src/sources/albacheon.js');
  const r = await albacheon.fetchJobs({ settings: S, tick: 0, fetchImpl, nowMs: NOW, env });
  assert.equal(r.jobs.length, 1); assert.equal(detailCalls, 1);
  const t = await runTick(env, { fetchImpl, nowMs: NOW });
  assert.equal(t.sources.alba.added, 1);
  assert.equal(sent.filter((m) => /호텔/.test(m.text)).length >= 1, true);
  const before = detailCalls;
  await runTick(env, { fetchImpl, nowMs: NOW + 61e3 });
  assert.equal(detailCalls - before <= 1, true, '이미 저장된 공고 상세를 매 틱 재조회하지 않음(재확인 1건 이내)');
});

test('교차 중복 병합: 알바몬 대표 + 알바천국은 중복 처리, 알림 1회, 링크 보존', async () => {
  const { handleApi } = await import('../src/api.js');
  const db = makeDB(), sent = [];
  const env = { DB: db, APP_TOKEN: 'tok-12345678', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: 'c' };
  const { ingest } = await import('../src/scan.js');
  const mk = (source, id, title, extra = {}) => ({ id: `${source}:${id}`, source, ext_id: String(id), title, company: '그랜드호텔', category: '서빙', address: '서울 관악구 봉천로 1', lat: 37.4784, lng: 126.9516, travel_min: 5, work_date: '2026-12-16', start_time: '12:00', end_time: '18:00', pay_text: '시급 12,000원', pay_amount: 12000, pay_unit: '시급', pay_timing: 'same_day', phone: null, apply_url: `https://x/${source}/${id}`, apply_methods: [], status: 'open', flags: [], ...extra });
  await ingest(env, [mk('albamon', 1, '호텔 연회 홀서빙 당일지급')], S, NOW);
  const r = await ingest(env, [mk('alba', 9, '호텔 연회 홀서빙 당일지급 모집')], S, NOW + 1000);
  assert.equal(r.merged, 1);
  const n = await db.prepare(`SELECT COUNT(*) c FROM notifications WHERE kind='new'`).first();
  assert.equal(n.c, 1, '두 사이트에 올라도 알림은 1회');
  const d = await db.prepare(`SELECT duplicate_of FROM jobs WHERE id='alba:9'`).first();
  assert.equal(d.duplicate_of, 'albamon:1');
  const res = await handleApi(new Request('https://x/api/jobs?date=2026-12-16', { headers: { authorization: 'Bearer tok-12345678' } }), env, {}, NOW);
  const j = await res.json();
  assert.equal(j.jobs.length, 1);
  assert.deepEqual(j.jobs[0].alt.map((a) => a.source), ['alba']);
});
