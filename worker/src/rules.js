// 조건 판정/파싱 순수 함수 (테스트 용이). 불명확한 값은 null = "미확인".
export const DEFAULT_SETTINGS = {
  origin: { name: '서울대입구역', lat: 37.4813, lng: 126.9527 },
  maxTravelMin: 40,
  allowUnknownTravel: true,
  dayStart: '08:00',          // 이 시각 이전 시작 = 새벽/야간 제외
  dayEnd: '21:00',            // 이 시각 이후 종료 = 야간 제외
  allowUnknownTime: true,     // 근무시간 미확인 공고 허용(표시는 미확인)
  maxPayDays: 3,              // 지급 허용 상한(일)
  allowUnknownPay: true,
  includeKeywords: ['홀서빙','서빙','홀','주방보조','주방','설거지','세척','행사','이벤트','호텔','연회','웨이터','뷔페','물류','분류','포장','사무보조','사무','데이터입력','리셉션','스태프','staff'],
  requireInclude: true,
  excludeKeywords: ['상하차','하차','상차','철거','이사','인테리어','현장','건설','야간','심야','새벽','야근','택배기사','배달','라이더','지게차','하역','중량물','냉동창고','청소','미화','가사','베이비시터','주차'],
  daysAhead: 2,               // 알림 대상: 오늘~모레
  responseWaitMin: 30,        // 지원 후 응답 없으면 확인 알림(분)
  preShiftMin: 90,            // 출근 전 알림(분)
  notify: true,
  scanAreas: ['I050','I120','I140','I010','I080','I070','I200'], // 서울 구 코드(관악 등) 순환 스캔
  profile: { name: '', phone: '', note: '' },
};

export const kstNow = (ms = Date.now()) => new Date(ms + 9 * 3600e3);
export const kstDate = (ms = Date.now(), plusDays = 0) =>
  new Date(ms + 9 * 3600e3 + plusDays * 864e5).toISOString().slice(0, 10);
const hm = (s) => { const m = /^(\d{1,2}):(\d{2})$/.exec(s || ''); return m ? +m[1] * 60 + +m[2] : null; };

export function haversineKm(a, b) {
  const R = 6371, r = (x) => (x * Math.PI) / 180;
  const dLa = r(b.lat - a.lat), dLo = r(b.lng - a.lng);
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
// 대중교통 이동시간 "추정": 직선거리 x1.3 우회 / 평균 약 21km/h(대기·환승·도보 포함) + 고정 8분. 정확 값 아님.
export function estimateTravelMin(origin, lat, lng) {
  if (!lat || !lng) return null;
  const km = haversineKm(origin, { lat, lng }) * 1.3;
  return Math.round(8 + (km / 21) * 60);
}

export function parseTime(text) {
  const m = /(\d{1,2}):(\d{2})\s*~\s*(\d{1,2}):(\d{2})/.exec(text || '');
  if (!m) return { start: null, end: null, overnight: false };
  const p = (h, mi) => String(h).padStart(2, '0') + ':' + mi;
  const start = p(m[1], m[2]), end = p(m[3], m[4]);
  const overnight = /익일/.test(text) || hm(end) <= hm(start);
  return { start, end, overnight };
}

// "12/25" 또는 제목의 "12월 16일", "12.16" -> YYYY-MM-DD (지난 날짜는 그대로 지난 날짜로 둔다)
export function parseDate(workingDate, title, nowMs = Date.now()) {
  const today = kstDate(nowMs), y = +today.slice(0, 4);
  let m = /(\d{1,2})\s*[\/.]\s*(\d{1,2})/.exec(workingDate || '') ||
    /(\d{1,2})\s*월\s*(\d{1,2})\s*일/.exec(title || '') ||
    /(?:^|[\[\s(])(\d{1,2})\.(\d{1,2})(?:[\]\s)\/~]|$)/.exec(title || '') ||
    /(?:^|[^\d\/])(\d{1,2})\/(\d{1,2})(?=[\s,)(\]~일]|$)/.exec(title || '');
  if (!m) return { date: null, source: null };
  const mo = +m[1], d = +m[2];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return { date: null, source: null };
  const iso = (yy) => `${yy}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  let date = iso(y);
  if (date < kstDate(nowMs, -150)) date = iso(y + 1); // 연말에 1월 날짜 등
  return { date, source: workingDate && /\d/.test(workingDate) ? 'list' : 'title' };
}

export function parsePayTiming(...texts) {
  // 여러 표기가 충돌하면 보수적으로 가장 늦은 지급일을 택한다. "주급가능" 같은 옵션 표기는 지급일로 보지 않는다.
  const t = texts.filter(Boolean).join(' ');
  const found = [];
  if (/당일\s*(지급|정산|입금)|즉시\s*(지급|정산|입금)|급여\s*당일|일급\s*당일/.test(t)) found.push(0);
  if (/(익일|다음\s*날)\s*(지급|정산|입금)?/.test(t)) found.push(1);
  if (/(2|3|이|삼)\s*일\s*(이내|내|후)\s*(지급|정산|입금)?/.test(t)) found.push(3);
  if (!found.length) return 'unknown';
  return ['same_day', 'next_day', 'within_3d'][found.includes(3) ? 2 : Math.max(...found)];
}
const PAY_DAYS = { same_day: 0, next_day: 1, within_3d: 3, unknown: null };

export function parseCancelFlags(title) {
  const f = [];
  if (/취소|마감|모집\s*종료|인원\s*충족/.test(title || '')) f.push('closed_hint');
  if (/재모집|추가\s*모집|긴급\s*모집|급구/.test(title || '')) f.push('recruit_again');
  return f;
}

export const normalizeText = (s) => (s || '').toLowerCase().replace(/[\s\[\]()（）・·\-_/~,.!@#$%^&*★☆♥]/g, '');
export function fingerprintOf(j) {
  if (!j.company || !j.address) return null;
  return [normalizeText(j.company), normalizeText(j.address).slice(0, 14), j.work_date || '', j.start_time || ''].join('|');
}

const bigrams = (s) => { const t = normalizeText(s), o = new Set(); for (let i = 0; i < t.length - 1; i++) o.add(t.slice(i, i + 2)); return o; };
export function titleSimilarity(a, b) {
  const A = bigrams(a), B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let n = 0; for (const x of A) if (B.has(x)) n++;
  return n / (A.size + B.size - n);
}
// 서로 다른 사이트에 올라온 같은 공고인지: 날짜·시작시간·급여가 모순되지 않고, 제목이 비슷하며, 같은 장소(좌표 150m 이내 또는 업체명 일치)일 때만.
export function isSameJob(a, b) {
  if (a.source === b.source) return false;
  if (a.work_date && b.work_date && a.work_date !== b.work_date) return false;
  if (a.start_time && b.start_time && a.start_time !== b.start_time) return false;
  if (a.pay_amount && b.pay_amount && a.pay_unit === b.pay_unit && a.pay_amount !== b.pay_amount) return false;
  if (titleSimilarity(a.title, b.title) < 0.55) return false;
  // 제목의 숫자(급여·날짜·인원 등)가 서로 다르면 다른 공고. 오병합은 공고를 가리므로 보수적으로.
  const nums = (t) => [...new Set(t.match(/\d+/g) || [])].sort().join(',');
  const na = nums(a.title), nb = nums(b.title);
  if (na && nb && na !== nb) return false;
  if (a.lat && a.lng && b.lat && b.lng) return haversineKm(a, b) <= 0.15;
  const ca = normalizeText(a.company), cb = normalizeText(b.company);
  return !!ca && !!cb && (ca === cb || ca.includes(cb) || cb.includes(ca));
}

// 판정: {matched, reason, score, flags}
export function evaluate(j, s, nowMs = Date.now()) {
  const flags = [...(j.flags || [])];
  const text = [j.title, j.category, j.company].join(' ');
  const rej = (reason) => ({ matched: 0, reason, score: 0, flags });

  if (j.status !== 'open') return rej('모집 마감/취소');
  if (flags.includes('closed_hint')) return rej('제목에 마감/취소 표시');
  const ex = s.excludeKeywords.find((k) => text.includes(k));
  if (ex) return rej(`제외 키워드: ${ex}`);
  if (s.requireInclude && !s.includeKeywords.some((k) => text.toLowerCase().includes(k.toLowerCase()))) return rej('허용 직종 키워드 없음');

  const today = kstDate(nowMs);
  if (j.work_date && j.work_date < today) return rej('근무일 지남');

  if (j.travel_min == null) { if (!s.allowUnknownTravel) return rej('이동시간 미확인'); }
  else if (j.travel_min > s.maxTravelMin) return rej(`이동 ${j.travel_min}분(추정) > ${s.maxTravelMin}분`);

  const st = hm(j.start_time), en = hm(j.end_time);
  if (st == null) { if (!s.allowUnknownTime) return rej('근무시간 미확인'); }
  else {
    if (st < hm(s.dayStart)) return rej('새벽/이른 시작');
    if (j.overnight || (en != null && en > hm(s.dayEnd))) return rej('야간 근무');
  }

  const pd = PAY_DAYS[j.pay_timing];
  if (pd == null) { if (!s.allowUnknownPay) return rej('지급일 미확인'); }
  else if (pd > s.maxPayDays) return rej('지급 지연');

  let score = 50;
  score += { same_day: 25, next_day: 15, within_3d: 5, unknown: 0 }[j.pay_timing] ?? 0;
  if (j.travel_min != null) score += j.travel_min <= 20 ? 15 : j.travel_min <= 30 ? 8 : 0;
  if (j.work_date) score += 5;
  if (st != null) score += 5;
  if (flags.includes('recruit_again')) score += 3;
  return { matched: 1, reason: null, score, flags };
}

export function contentHash(j) {
  return [j.title, j.pay_text, j.work_date, j.start_time, j.end_time, j.status, j.pay_timing, j.address].join('¦');
}
export const PAY_LABEL = { same_day: '당일지급', next_day: '익일지급', within_3d: '3일 이내 지급', unknown: '지급일 미확인' };

// 두 일정이 겹치는지. 시간 미확인이면 '가능성'으로 표시.
export function overlap(a, b) {
  if (!a.work_date || a.work_date !== b.work_date) return null;
  const as = hm(a.start_time), ae = hm(a.end_time), bs = hm(b.start_time), be = hm(b.end_time);
  if (as == null || ae == null || bs == null || be == null) return 'maybe';
  const aE = ae <= as ? ae + 1440 : ae, bE = be <= bs ? be + 1440 : be;
  return as < bE && bs < aE ? 'yes' : null;
}
