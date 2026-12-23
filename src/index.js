import { Hono } from 'hono';
import { securityHeaders } from './middleware.js';
import { auth } from './routes/auth.js';
import { platform } from './routes/platform.js';
import { school } from './routes/school.js';
import { finance } from './routes/finance.js';
import { publicRoutes } from './routes/public.js';

import { academics } from './routes/academics.js';

const app = new Hono();
app.use('/api/*', securityHeaders);
// Reject cross-site state-changing requests (defence in depth beside SameSite cookies and CSRF tokens).
app.use('/api/*', async (c, next) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(c.req.method)) {
    const o = c.req.header('origin');
    if (o && new URL(o).host !== new URL(c.req.url).host) return c.json({ error: 'Cross-origin request blocked' }, 403);
  }
  await next();
});
app.route('/api/auth', auth);
app.route('/api/public', publicRoutes);
app.route('/api/platform', platform);
app.route('/api/school', school);
app.route('/api/finance', finance);
app.route('/api/academics', academics);
app.notFound((c) => (c.req.path.startsWith('/api/') ? c.json({ error: 'Not found' }, 404) : c.env.ASSETS ? c.env.ASSETS.fetch(c.req.raw) : c.text('Not found', 404)));
app.onError((e, c) => { console.error(e); const rule = /RULE: ([^:]+?)(?:: SQLITE\w*)?$/.exec(e.message || ''); if (rule) return c.json({ error: rule[1] }, 400); return c.json({ error: 'Something went wrong' }, 500); });

export default {
  fetch: app.fetch,
  // Daily: expire subscriptions after grace, prune sessions and rate limits.
  async scheduled(_evt, env) {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM sessions WHERE expires_at < datetime('now')"),
      env.DB.prepare("DELETE FROM rate_limits WHERE window_start < strftime('%s','now') - 86400"),
      env.DB.prepare(`UPDATE subscriptions SET status='grace' WHERE status IN ('trial','active') AND expires_on < date('now')`),
      env.DB.prepare(`UPDATE subscriptions SET status='expired' WHERE status='grace'
        AND date(expires_on,'+'||(SELECT grace_days FROM subscription_plans p WHERE p.id=subscriptions.plan_id)||' days') < date('now')`),
      env.DB.prepare(`UPDATE schools SET status='suspended' WHERE status IN ('trial','active') AND id IN
        (SELECT school_id FROM subscriptions s WHERE s.id=(SELECT MAX(id) FROM subscriptions WHERE school_id=s.school_id) AND s.status='expired')`),
    ]);
  },
};
export { app };
