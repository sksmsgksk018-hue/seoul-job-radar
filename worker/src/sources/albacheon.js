// 알바천국(alba.co.kr) — robots.txt가 허용하는 /job/ 경로의 공개 목록·상세만 사용. 로그인/우회 없음.
// 목록의 지역은 '동정보'라 실제 근무지와 다를 수 있어(예: 목록 송파구, 실제 경기 광주) 상세 페이지의 주소·좌표로 확정한다.
import { estimateTravelMin, parseTime, parseDate, parsePayTiming, parseCancelFlags, kstDate } from '../rules.js';

const BASE = 'https://www.alba.co.kr';
const UA = 'Mozilla/5.0 (compatible; PersonalAlbaAgent/1.0; personal non-commercial use)';
const DETAIL_PER_TICK = 4;

// 서울 25개 구 중심 좌표(근사). 상세 조회 전 후보 거르기용이며 최종 판정은 상세 좌표 기준.
export const GU = { 강남구:[37.5172,127.0473],강동구:[37.5301,127.1238],강북구:[37.6396,127.0257],강서구:[37.5509,126.8495],관악구:[37.4784,126.9516],광진구:[37.5385,127.0823],구로구:[37.4954,126.8874],금천구:[37.4519,126.9020],노원구:[37.6542,127.0568],도봉구:[37.6688,127.0471],동대문구:[37.5744,127.0396],동작구:[37.5124,126.9393],마포구:[37.5663,126.9019],서대문구:[37.5791,126.9368],서초구:[37.4837,127.0324],성동구:[37.5634,127.0369],성북구:[37.5894,127.0167],송파구:[37.5145,127.1059],양천구:[37.5169,126.8664],영등포구:[37.5264,126.8962],용산구:[37.5384,126.9654],은평구:[37.6027,126.9291],종로구:[37.5735,126.9790],중구:[37.5641,126.9979],중랑구:[37.6063,127.0926] };

const strip = (s) => (s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

export function parseList(html) {
  const parts = html.split(/(?=<tr class="[^"]*" data-imid=')/).slice(1);
  const seen = new Set(), rows = [];
  for (const p of parts) {
    const id = /data-imid='(\d+)'/.exec(p)?.[1];
    if (!id || seen.has(id)) continue; seen.add(id);
    const g = (re) => re.exec(p)?.[1];
    rows.push({
      id, company: strip(g(/class='company'>([\s\S]*?)<\/span>/)),
      title: strip(g(/<span class='title'>([\s\S]*?)<\/span>/)),
      local: strip(g(/class='local first'[^>]*>([\s\S]*?)<\/td>/)),
      time: strip(g(/<td class='data'>([\s\S]*?)<\/td>/)),
      pay: strip(g(/<td class='pay'>([\s\S]*?)<\/td>/)),
    });
  }
  if (!rows.length) throw new Error('알바천국 목록 행 없음(구조 변경 또는 차단)');
  return rows;
}

// 상세 페이지 파싱. 없는 값은 null.
export function parseDetail(html) {
  const lat = parseFloat(/lat = '([\d.]+)'/.exec(html)?.[1]);
  const lng = parseFloat(/lng = '([\d.]+)'/.exec(html)?.[1]);
  const t = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, '|').replace(/&nbsp;/g, ' ').replace(/[\s|]*\|[\s|]*/g, ' | ');
  if (!t.includes('상세모집내용')) return { closed: true };
  const after = (label, len = 160) => { const i = t.indexOf(label); return i < 0 ? null : t.slice(i + label.length, i + label.length + len); };
  const addr = /근무지 정보 \| (.*?) \| 근무지 주소 복사/.exec(t)?.[1]?.trim() || null;
  const payBlock = /근무조건 \| 급여 \|(.*?)\| 근무기간/.exec(t)?.[1] || '';
  const period = /근무기간 \|(.*?)\| 근무시간/.exec(t)?.[1] || '';
  const timeText = /근무시간 \| (\d{1,2}:\d{2}\s*~\s*\d{1,2}:\d{2})/.exec(t)?.[1] || null;
  const parts = /모집직종 \|(.*?)\| 근무요일/.exec(t)?.[1]?.replace(/ , /g, ',').replace(/\|/g, '').trim() || null;
  const how = /지원방법 \|(.*?)\| 문의 시/.exec(t)?.[1] || '';
  const methods = [];
  if (/문자지원/.test(how)) methods.push('SMS');
  if (/전화/.test(how)) methods.push('PHONE');
  if (/온라인|이메일|홈페이지/.test(how)) methods.push('ONLINE');
  const deadline = /모집마감 \| (.*?) \| 모집인원/.exec(t)?.[1]?.trim() || null;
  const amount = parseInt((/([\d,]{4,})\s*\|?\s*원/.exec(payBlock)?.[1] || '').replace(/,/g, ''), 10) || null;
  const unit = /^\s*(시급|일급|주급|월급|건별)/.exec(payBlock)?.[1] || null;
  return {
    closed: false, address: addr, lat: lat || null, lng: lng || null, payBlock: payBlock.trim(), amount, unit,
    period: period.replace(/\s+/g, ' ').trim(), timeText, category: parts, methods, deadline,
    title: /채용정보 : (.*?) - 알바천국/.exec(t)?.[1] || null,
  };
}

export function normalize(row, d, settings, nowMs = Date.now()) {
  const title = d.title || row.title;
  const tm = parseTime(d.timeText || row.time);
  const { date } = parseDate(/\((\d{1,2})월\s*(\d{1,2})일\)/.test(d.period) ? d.period : '', title + ' ' + d.period, nowMs);
  const dl = /(\d{4})[.\-](\d{1,2})[.\-](\d{1,2})/.exec(d.deadline || '');
  const expired = dl && `${dl[1]}-${dl[2].padStart(2, '0')}-${dl[3].padStart(2, '0')}` < kstDate(nowMs);
  return {
    id: `alba:${row.id}`, source: 'alba', ext_id: row.id, title, company: row.company || null,
    category: d.category || '', address: d.address || null, lat: d.lat, lng: d.lng,
    travel_min: estimateTravelMin(settings.origin, d.lat, d.lng),
    work_date: date, start_time: tm.start, end_time: tm.end, overnight: tm.overnight,
    pay_text: d.unit && d.amount ? `${d.unit} ${d.amount.toLocaleString('en-US')}원` : (row.pay || null),
    pay_amount: d.amount, pay_unit: d.unit,
    pay_timing: parsePayTiming(title, d.payBlock),
    phone: null, // 상세에서 '확인하기' 클릭 후에만 노출되므로 수집하지 않음(미확인)
    apply_url: `${BASE}/job/Detail?adid=${row.id}`, apply_methods: d.methods || [],
    status: expired ? 'closed' : 'open', flags: parseCancelFlags(title),
  };
}

async function get(url, fetchImpl) {
  const r = await fetchImpl(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9' } });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.text();
}
const listUrl = (period, page) => `${BASE}/job/area/MainArea?viewtype=A&sidocd=02&workperiodcd=${period}&page=${page}`;

// 목록에서 서울 중 이동 가능한 구 후보만 추림(구 중심 기준 여유 +12분)
export function candidate(row, settings) {
  const gu = Object.keys(GU).find((g) => row.local.startsWith(g));
  if (!gu) return false;
  const t = estimateTravelMin(settings.origin, GU[gu][0], GU[gu][1]);
  if (t > settings.maxTravelMin + 12) return false;
  const text = row.title + ' ' + row.company;
  return !settings.excludeKeywords.some((k) => text.includes(k));
}

export const albacheon = {
  name: 'alba', label: '알바천국',
  async fetchJobs({ settings, tick, fetchImpl = fetch, nowMs = Date.now(), env }) {
    // 한 틱에 한 목록만 가져와 CPU/요청 수를 낮춘다(하루 H01 p1,p2 → 1주일이하 H02 p1 순환)
    const plan = [['H01', 1], ['H01', 2], ['H02', 1]][tick % 3];
    const rows = parseList(await get(listUrl(...plan), fetchImpl));
    const cands = rows.filter((r) => candidate(r, settings));
    let unknown = cands;
    if (env?.DB && cands.length) {
      const ids = cands.map((r) => 'alba:' + r.id);
      const { results } = await env.DB.prepare(`SELECT id FROM jobs WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all();
      const known = new Set(results.map((r) => r.id));
      unknown = cands.filter((r) => !known.has('alba:' + r.id));
    }
    const jobs = [], warnings = [];
    for (const r of unknown.slice(0, DETAIL_PER_TICK)) {
      try {
        const d = parseDetail(await get(`${BASE}/job/Detail?adid=${r.id}`, fetchImpl));
        if (d.closed) continue;
        jobs.push(normalize(r, d, settings, nowMs));
      } catch (e) { warnings.push(String(e.message || e)); }
    }
    if (!jobs.length && warnings.length) throw new Error(warnings[0]);
    return { jobs, warnings: warnings.concat(unknown.length > DETAIL_PER_TICK ? [`상세 대기 ${unknown.length - DETAIL_PER_TICK}건(다음 틱에 처리)`] : []) };
  },
  async recheck(job, { fetchImpl = fetch, nowMs = Date.now() } = {}) {
    const d = parseDetail(await get(`${BASE}/job/Detail?adid=${job.ext_id}`, fetchImpl));
    if (d.closed) return { status: 'closed' };
    const n = normalize({ id: job.ext_id, title: job.title, company: job.company, time: '', pay: '' }, d, { origin: { lat: 0, lng: 0 } }, nowMs);
    const patch = { status: n.status };
    if (n.pay_timing !== 'unknown') patch.pay_timing = n.pay_timing;
    return patch;
  },
};
