// 수동 실검증: node test/live.mjs  (curl 경유 fetch 주입 — 프록시 환경용)
import { execFileSync } from 'node:child_process';
import { makeDB } from './d1shim.js';
import { runTick } from '../src/scan.js';
const curlFetch = async (url, init = {}) => {
  if (String(url).includes('telegram')) { console.log('[TG]', JSON.parse(init.body).text.split('\n').slice(0, 7).join(' | ')); return new Response('{"ok":true}'); }
  const out = execFileSync('curl', ['-s', '-m', '25', '-A', init.headers?.['User-Agent'] || 'x', '-w', '\n%{http_code}', url], { maxBuffer: 50e6 }).toString();
  const i = out.lastIndexOf('\n'); return new Response(out.slice(0, i), { status: +out.slice(i + 1) });
};
const db = makeDB();
const env = { DB: db, TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: 'c' };
let r; for (let i = 0; i < 3; i++) { const t0 = performance.now(); r = await runTick(env, { fetchImpl: curlFetch, nowMs: Date.now() + i * 61e3 }); console.log('tick', i, Math.round(performance.now() - t0) + 'ms(네트워크 포함)'); }
console.log(JSON.stringify(r, null, 1));
const q = async (s) => (await db.prepare(s).all()).results;
console.log('총', (await q('select count(*) c from jobs'))[0].c, '통과', (await q('select count(*) c from jobs where matched=1'))[0].c);
console.log((await q(`select reject_reason r,count(*) c from jobs where matched=0 group by r order by c desc limit 8`)).map((x) => `${x.r}:${x.c}`).join(' / '));
for (const j of await q(`select title,work_date,start_time,end_time,pay_text,pay_timing,travel_min,address,apply_url from jobs where matched=1 order by score desc limit 6`)) console.log(JSON.stringify(j));
import { DEFAULT_SETTINGS as S } from '../src/rules.js';
for (const j of await q(`select title,category,company,pay_timing from jobs where matched=1`)) {
  const t = [j.title, j.category, j.company].join(' ').toLowerCase();
  console.log('MATCH', j.title.slice(0, 28), '|', j.category, '|', j.pay_timing, '|', S.includeKeywords.filter((k) => t.includes(k.toLowerCase())).join(','));
}
console.log('--- 교차 병합 샘플');
for (const x of await q(`select a.title t1,a.source s1,b.title t2,b.source s2 from jobs a join jobs b on a.duplicate_of=b.id where a.source<>b.source limit 6`)) console.log(x.s1, x.t1.slice(0, 30), '=>', x.s2, x.t2.slice(0, 30));
console.log('같은 소스 병합', (await q(`select count(*) c from jobs a join jobs b on a.duplicate_of=b.id where a.source=b.source`))[0].c, '/ 교차 병합', (await q(`select count(*) c from jobs a join jobs b on a.duplicate_of=b.id where a.source<>b.source`))[0].c);
