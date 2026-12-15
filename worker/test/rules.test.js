import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTime, parseDate, parsePayTiming, evaluate, DEFAULT_SETTINGS as S, estimateTravelMin, overlap } from '../src/rules.js';

const NOW = Date.parse('2026-12-15T10:00:00+09:00');
const base = { title: '홀서빙 단기', category: '서빙', company: 'A', status: 'open', flags: [], travel_min: 20, work_date: '2026-12-16', start_time: '12:00', end_time: '18:00', pay_timing: 'same_day' };

test('시간 파싱', () => {
  assert.deepEqual(parseTime('08:00~13:00'), { start: '08:00', end: '13:00', overnight: false });
  assert.equal(parseTime('16:30~03:00 (익일)').overnight, true);
  assert.equal(parseTime('시간협의').start, null);
});
test('날짜 파싱: 목록/제목/없음', () => {
  assert.equal(parseDate('12/25', '', NOW).date, '2026-12-25');
  assert.equal(parseDate('', '[12월 16일 하루/당일지급]', NOW).date, '2026-12-16');
  assert.equal(parseDate('', '겨울방학 알바', NOW).date, null);
  assert.equal(parseDate('11/3', '', NOW).date, '2026-11-03'); // 지난 날짜는 지난 날짜로
});
test('지급일 파싱', () => {
  assert.equal(parsePayTiming('일급13만 당일지급'), 'same_day');
  assert.equal(parsePayTiming('익일지급'), 'next_day');
  assert.equal(parsePayTiming('협의'), 'unknown');
  assert.equal(parsePayTiming('[4시간 6만원] #다음날입금'), 'next_day');
  assert.equal(parsePayTiming('주급가능'), 'unknown');
  assert.equal(parsePayTiming('다음날 입금', '급여당일지급'), 'next_day'); // 충돌 시 보수적
});
test('서울대입구역 → 관악/강남 이동시간 추정 합리성', () => {
  const o = S.origin;
  assert.ok(estimateTravelMin(o, 37.4784, 126.9516) < 20);      // 봉천동 인근
  assert.ok(estimateTravelMin(o, 37.4979, 127.0276) > 30);      // 강남역
  assert.equal(estimateTravelMin(o, null, null), null);
});
test('판정: 통과/제외', () => {
  assert.equal(evaluate(base, S, NOW).matched, 1);
  assert.match(evaluate({ ...base, title: '상하차 단기' }, S, NOW).reason, /제외 키워드/);
  assert.match(evaluate({ ...base, travel_min: 55 }, S, NOW).reason, /이동/);
  assert.match(evaluate({ ...base, start_time: '17:00', end_time: '23:30' }, S, NOW).reason, /야간/);
  assert.match(evaluate({ ...base, start_time: '22:00', end_time: '02:00', overnight: true }, S, NOW).reason, /야간|새벽/);
  assert.match(evaluate({ ...base, pay_timing: 'unknown' }, { ...S, allowUnknownPay: false }, NOW).reason, /지급일 미확인/);
  assert.match(evaluate({ ...base, work_date: '2026-12-10' }, S, NOW).reason, /지남/);
  assert.match(evaluate({ ...base, status: 'closed' }, S, NOW).reason, /마감/);
  assert.match(evaluate({ ...base, title: '아무 일', category: '' }, S, NOW).reason, /키워드/);
  assert.match(evaluate({ ...base, title: '집청소 알바', category: '청소·미화, 베이비시터·가사도우미' }, S, NOW).reason, /제외 키워드/);
});
test('미확인은 추측 없이 통과(설정 허용 시)', () => {
  const r = evaluate({ ...base, start_time: null, end_time: null, travel_min: null, pay_timing: 'unknown' }, S, NOW);
  assert.equal(r.matched, 1);
});
test('일정 겹침 감지', () => {
  const a = { work_date: '2026-12-16', start_time: '10:00', end_time: '14:00' };
  assert.equal(overlap(a, { work_date: '2026-12-16', start_time: '13:00', end_time: '18:00' }), 'yes');
  assert.equal(overlap(a, { work_date: '2026-12-16', start_time: '14:00', end_time: '18:00' }), null);
  assert.equal(overlap(a, { work_date: '2026-12-16', start_time: null, end_time: null }), 'maybe');
  assert.equal(overlap(a, { work_date: '2026-12-17', start_time: '10:00', end_time: '14:00' }), null);
});

import { isSameJob, titleSimilarity } from '../src/rules.js';
test('교차 사이트 중복 판정(실데이터 쌍)', () => {
  const am = { source: 'albamon', title: '금융전문가 및 관리자 단기 연수 프로젝트 (지원금지급)', company: '신한라이프', lat: 37.5003, lng: 127.0366, work_date: null, start_time: '14:00', pay_amount: 50000, pay_unit: '일급' };
  const ab = { source: 'alba', title: '금융전문가 및 관리자 단기연수 프로젝트 (지원금지급)', company: '신한라이프', lat: 37.5004, lng: 127.0367, work_date: '2026-12-21', start_time: '14:00', pay_amount: 50000, pay_unit: '일급' };
  assert.ok(titleSimilarity(am.title, ab.title) > 0.7);
  assert.equal(isSameJob(am, ab), true);
  assert.equal(isSameJob(am, { ...ab, lat: 37.5665, lng: 126.978 }), false, '다른 장소');
  assert.equal(isSameJob(am, { ...ab, start_time: '09:00' }), false, '다른 시작시간');
  assert.equal(isSameJob(am, { ...ab, work_date: '2026-12-22' }, ), true, '날짜는 한쪽만 확인되면 모순 아님');
  assert.equal(isSameJob({ ...am, work_date: '2026-12-20' }, ab), false, '날짜 불일치');
  assert.equal(isSameJob(am, { ...ab, pay_amount: 60000 }), false, '급여 불일치');
  assert.equal(isSameJob(am, { ...ab, title: '호텔 연회 홀서빙 당일지급' }), false, '제목 상이');
  assert.equal(isSameJob(am, { ...ab, source: 'albamon' }), false, '같은 소스는 대상 아님');
  const cp = (t) => ({ source: 'x', title: t, company: '쿠팡', lat: 37.4, lng: 127.0, work_date: null, start_time: null });
  assert.equal(isSameJob(cp('[겨울방학 알바는 쿠팡에서]일최대14만원/대학생 환영'), { ...cp('★겨울방학 알바는 쿠팡에서★일최대16만원/대학생 환영'), source: 'y' }), false, '제목 숫자(급여) 다르면 별개');
  assert.equal(isSameJob(cp('[겨울방학 알바는 쿠팡에서]일최대9만원/대학생 환영'), { ...cp('★겨울방학 알바는 쿠팡에서★일최대9만원/대학생 환영'), source: 'y' }), true);
});
