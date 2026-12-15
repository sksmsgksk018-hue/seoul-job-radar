import { PAY_LABEL } from './rules.js';

const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

export function jobMessage(j, kind, extra = '') {
  const head = { new: '🆕 새 공고', changed: '✏️ 공고 변경', reopened: '🔁 재모집/재오픈', closed: '❌ 마감' }[kind] || kind;
  const time = j.start_time ? `${j.start_time}~${j.end_time || '?'}${j.overnight ? '(익일)' : ''}` : '시간 미확인';
  const trav = j.travel_min != null ? `약 ${j.travel_min}분 (직선거리 기반 추정)` : '미확인';
  return [
    `${head}${extra ? ' · ' + esc(extra) : ''}`,
    `<b>${esc(j.title)}</b>`,
    `📅 ${esc(j.work_date || '날짜 미확인')} ${esc(time)}`,
    `💰 ${esc(j.pay_text || '급여 미확인')} / ${PAY_LABEL[j.pay_timing] || '지급일 미확인'}`,
    `📍 ${esc(j.address || '장소 미확인')}`,
    `🚇 서울대입구역 기준 ${trav}`,
    `📌 모집: ${j.status === 'open' ? '모집중' : '마감/취소'}`,
  ].join('\n');
}

export async function enqueue(db, items, nowMs) {
  if (!items.length) return;
  await db.batch(items.map((n) => db.prepare(
    `INSERT OR IGNORE INTO notifications(dedupe_key,kind,body,url,created_at,next_try) VALUES(?,?,?,?,?,0)`
  ).bind(n.key, n.kind, n.body, n.url || null, nowMs)));
}

// 대기 중 알림 전송. 실패 시 지수 백오프 재시도(최대 8회).
export async function flush(env, nowMs, fetchImpl = fetch, limit = 8) {
  const { results } = await env.DB.prepare(
    `SELECT * FROM notifications WHERE status='pending' AND next_try<=? ORDER BY id LIMIT ?`
  ).bind(nowMs, limit).all();
  if (!results.length) return { sent: 0, failed: 0 };
  const token = env.TELEGRAM_BOT_TOKEN, chat = env.TELEGRAM_CHAT_ID;
  let sent = 0, failed = 0; const stmts = [];
  for (const n of results) {
    let err = null;
    if (!token || !chat) err = 'TELEGRAM 시크릿 미설정';
    else {
      try {
        const body = { chat_id: chat, text: n.body, parse_mode: 'HTML', disable_web_page_preview: true };
        if (n.url) body.reply_markup = { inline_keyboard: [[{ text: '🔗 지원 페이지 열기', url: n.url }]] };
        const r = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
        if (!r.ok) err = `Telegram ${r.status}: ${(await r.text()).slice(0, 120)}`;
      } catch (e) { err = String(e.message || e); }
    }
    if (!err) { sent++; stmts.push(env.DB.prepare(`UPDATE notifications SET status='sent',sent_at=?,attempts=attempts+1,last_error=NULL WHERE id=?`).bind(nowMs, n.id)); }
    else {
      failed++;
      const attempts = n.attempts + 1;
      const dead = attempts >= 8;
      stmts.push(env.DB.prepare(`UPDATE notifications SET attempts=?,last_error=?,status=?,next_try=? WHERE id=?`)
        .bind(attempts, err, dead ? 'failed' : 'pending', nowMs + Math.min(2 ** attempts, 30) * 60e3, n.id));
    }
  }
  await env.DB.batch(stmts);
  return { sent, failed };
}
