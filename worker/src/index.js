import { handleApi } from './api.js';
import { runTick } from './scan.js';

export default {
  async fetch(req, env, ctx) {
    const p = new URL(req.url).pathname;
    if (p.startsWith('/api/')) return handleApi(req, env, ctx);
    return env.ASSETS.fetch(req);
  },
  // Cloudflare Cron Trigger: 매 분 실행 (GitHub Actions 미사용)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runTick(env).catch((e) => console.error('tick failed', e)));
  },
};
