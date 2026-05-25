import { Hono } from 'hono';
import { context } from '@devvit/web/server';
import { runDriftAudit } from '../core/drift';

export const scheduler = new Hono();

scheduler.post('/drift-audit', async (c) => {
  const sub = context.subredditName;
  if (!sub) {
    console.warn('[modsense] scheduler/drift-audit: no subreddit context');
    return c.json({ status: 'skipped' }, 200);
  }
  try {
    const result = await runDriftAudit(sub);
    console.log(
      `[modsense] scheduled drift audit r/${sub}: ${result.ruleCount} rule(s), ${result.removalCount} removal(s)`
    );
    return c.json({ status: 'success', ...result }, 200);
  } catch (err) {
    console.error('[modsense] scheduled drift audit failed:', err);
    return c.json({ status: 'error', error: String(err) }, 200);
  }
});
