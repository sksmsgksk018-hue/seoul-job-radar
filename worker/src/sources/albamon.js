// 알바몬 /jobs 목록·상세 (robots.txt 허용 경로, 서버 렌더링 내장 JSON 사용). 로그인/우회 없음.
import { estimateTravelMin, parseTime, parseDate, parsePayTiming, parseCancelFlags } from '../rules.js';

const BASE = 'https://www.albamon.com';
const UA = 'Mozilla/5.0 (compatible; PersonalAlbaAgent/1.0; personal non-commercial use)';

export function extractNextData(html) {
  const m = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html);
  if (!m) throw new Error('NEXT_DATA 없음(페이지 구조 변경 또는 차단)');
  return JSON.parse(m[1]);
}

export function parseList(html) {
  const nd = extractNextData(html);
  const qs = nd?.props?.pageProps?.dehydratedState?.queries || [];
  for (const q of qs) {
    const col = q?.state?.data?.base?.normal?.collection;
    if (Array.isArray(col)) return { items: col, total: q.state.data.base.pagination?.totalCount ?? null };
  }
  throw new Error('목록 데이터 경로 없음(구조 변경)');
}

export function normalize(it, settings, nowMs = Date.now()) {
  const title = it.recruitTitle || '';
  const t = parseTime(it.workingTime);
  const { date } = parseDate(it.workingDate, title, nowMs);
  const payAmount = parseInt(String(it.pay || '').replace(/[^\d]/g, ''), 10) || null;
  const methods = (it.applicationTypes || []).map((a) => a.key);
  const phone = typeof it.managerPhoneNumber === 'string' && /\d{2,}/.test(it.managerPhoneNumber) ? it.managerPhoneNumber : null;
  const payExtra = (it.payAddTypes || []).map((p) => p.description || '').join(' ');
  return {
    id: `albamon:${it.recruitNo}`, source: 'albamon', ext_id: String(it.recruitNo),
    title, company: it.companyName || null, category: (it.parts || []).join(', '),
    address: it.workplaceAddress || it.workplaceArea || null,
    lat: it.latitude || null, lng: it.longitude || null,
    travel_min: estimateTravelMin(settings.origin, it.latitude, it.longitude),
    work_date: date, start_time: t.start, end_time: t.end, overnight: t.overnight,
    pay_text: it.pay ? `${it.payType?.description || ''} ${it.pay}`.trim() : null,
    pay_amount: payAmount, pay_unit: it.payType?.description || null,
    pay_timing: it.payAdvance ? 'same_day' : parsePayTiming(title, payExtra),
    phone, apply_url: `${BASE}/jobs/detail/${it.recruitNo}`,
    apply_methods: methods,
    status: it.postStatusType?.key === 'POSTING' ? 'open' : 'closed',
    flags: parseCancelFlags(title),
    closing: it.closingDate || null,
  };
}

async function get(url, fetchImpl) {
  const r = await fetchImpl(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9' } });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.text();
}

// 한 번에 가져올 질의 목록: 서울 전체 최신(하루/1주일 미만) + 설정 구 순환 1곳
export function buildQueries(settings, tick) {
  const base = (q) => `${BASE}/jobs/total?${new URLSearchParams({ sort: 'POSTED_DATE', ...q })}`;
  const qs = [
    base({ areas: 'I000', workPeriodTypes: 'ONE_DAY', page: '1' }),
    base({ areas: 'I000', workPeriodTypes: 'ONE_DAY', page: '2' }),
    base({ areas: 'I000', workPeriodTypes: 'LESS_THAN_ONE_WEEK', page: '1' }),
  ];
  const areas = settings.scanAreas || [];
  if (areas.length) {
    const a = areas[tick % areas.length];
    qs.push(base({ areas: a, workPeriodTypes: 'ONE_DAY', page: '1' }));
    qs.push(base({ areas: a, workPeriodTypes: 'LESS_THAN_ONE_WEEK', page: '1' }));
  }
  return qs;
}

export const albamon = {
  name: 'albamon',
  label: '알바몬',
  async fetchJobs({ settings, tick, fetchImpl = fetch, nowMs = Date.now() }) {
    const out = new Map(); let okQueries = 0; const errors = [];
    for (const url of buildQueries(settings, tick)) {
      try {
        const { items } = parseList(await get(url, fetchImpl));
        okQueries++;
        for (const it of items) if (it.recruitNo) out.set(it.recruitNo, normalize(it, settings, nowMs));
      } catch (e) { errors.push(String(e.message || e)); }
    }
    if (!okQueries) throw new Error(errors[0] || '모든 질의 실패');
    return { jobs: [...out.values()], warnings: errors };
  },
  // 상세 페이지로 모집상태/지급일 재확인
  async recheck(job, { fetchImpl = fetch } = {}) {
    const nd = extractNextData(await get(`${BASE}/jobs/detail/${job.ext_id}`, fetchImpl));
    const v = nd?.props?.pageProps?.data?.viewData;
    if (!v) return { status: 'closed' }; // 상세 없음 = 삭제/마감 취급
    const open = v.postStatus?.key === 'OPEN';
    const pay = [...(v.payEtcInfo || []), ...(v.payAddTypes || []).map((p) => p.description)].join(' ');
    const timing = parsePayTiming(v.recruitTitle, pay);
    const patch = { status: open ? 'open' : 'closed' };
    if (timing !== 'unknown') patch.pay_timing = timing;
    return patch;
  },
};
