import { Hono } from 'hono';
import type {
  OnAppInstallRequest,
  OnAutomoderatorFilterPostRequest,
  OnAutomoderatorFilterCommentRequest,
  OnCommentSubmitRequest,
  OnPostSubmitRequest,
  OnModActionRequest,
  TriggerResponse,
} from '@devvit/web/shared';
import { reddit, settings } from '@devvit/web/server';
import { refreshRulesCache } from '../core/rules';
import {
  attachModNote,
  meetsThreshold,
  persistVerdict,
  runTriage,
  shouldTriage,
  type TriageVerdict,
} from '../core/triage';
import { recordModAction } from '../core/drift';

export const triggers = new Hono();

triggers.post('/on-app-install', async (c) => {
  const input = await c.req.json<OnAppInstallRequest>();
  const subName = input.subreddit?.name;
  console.log(`[modsense] installed on r/${subName ?? 'unknown'}`);
  if (subName) {
    await bootstrapSub(subName).catch((e) =>
      console.warn('[modsense] bootstrap failed:', e)
    );
  }
  return c.json<TriggerResponse>({}, 200);
});

triggers.post('/automod-filter-post', async (c) => {
  const input = await c.req.json<OnAutomoderatorFilterPostRequest>();
  const sub = input.subreddit?.name;
  const post = input.post;
  if (!sub || !post) return c.json<TriggerResponse>({}, 200);

  if (!(await shouldTriage(sub, 'post', post.id))) return c.json<TriggerResponse>({}, 200);

  try {
    const text = `${post.title}\n\n${post.selftext ?? ''}`.trim();
    const verdict = await runTriage({
      subredditName: sub,
      contentId: post.id,
      contentText: text,
      contentKind: 'post',
      authorName: input.author,
      autoModReason: input.reason,
    });
    await persistVerdict(sub, post.id, verdict);
    await maybeAnnotate(sub, input.author, post.id, verdict);
    console.log(
      `[modsense] post triage r/${sub} ${post.id}: ${verdict.verdict} (${verdict.confidence}) ${verdict.ruleId}`
    );
  } catch (err) {
    console.warn(`[modsense] post triage failed for ${post.id}:`, err);
  }
  return c.json<TriggerResponse>({}, 200);
});

triggers.post('/automod-filter-comment', async (c) => {
  const input = await c.req.json<OnAutomoderatorFilterCommentRequest>();
  const sub = input.subreddit?.name;
  const comment = input.comment;
  if (!sub || !comment) return c.json<TriggerResponse>({}, 200);

  if (!(await shouldTriage(sub, 'comment', comment.id))) return c.json<TriggerResponse>({}, 200);

  try {
    const verdict = await runTriage({
      subredditName: sub,
      contentId: comment.id,
      contentText: comment.body,
      contentKind: 'comment',
      authorName: input.author,
      autoModReason: input.reason,
    });
    await persistVerdict(sub, comment.id, verdict);
    await maybeAnnotate(sub, input.author, comment.id, verdict);
    console.log(
      `[modsense] comment triage r/${sub} ${comment.id}: ${verdict.verdict} (${verdict.confidence}) ${verdict.ruleId}`
    );
  } catch (err) {
    console.warn(`[modsense] comment triage failed for ${comment.id}:`, err);
  }
  return c.json<TriggerResponse>({}, 200);
});

triggers.post('/comment-submit', async (c) => {
  const input = await c.req.json<OnCommentSubmitRequest>();
  const sub = input.subreddit?.name;
  const comment = input.comment;
  const author = input.author?.name ?? 'unknown';
  if (!sub || !comment) return c.json<TriggerResponse>({}, 200);
  if (!(await shouldTriage(sub, 'comment', comment.id))) return c.json<TriggerResponse>({}, 200);

  try {
    const verdict = await runTriage({
      subredditName: sub,
      contentId: comment.id,
      contentText: comment.body,
      contentKind: 'comment',
      authorName: author,
    });
    await persistVerdict(sub, comment.id, verdict);
    if (verdict.verdict !== 'approve') {
      await maybeAnnotate(sub, author, comment.id, verdict);
    }
    console.log(
      `[modsense] new-comment triage r/${sub} ${comment.id}: ${verdict.verdict} (${verdict.confidence})`
    );
  } catch (err) {
    console.warn(`[modsense] comment-submit triage failed:`, err);
  }
  return c.json<TriggerResponse>({}, 200);
});

triggers.post('/post-submit', async (c) => {
  const input = await c.req.json<OnPostSubmitRequest>();
  const sub = input.subreddit?.name;
  const post = input.post;
  const author = input.author?.name ?? 'unknown';
  if (!sub || !post) return c.json<TriggerResponse>({}, 200);
  if (!(await shouldTriage(sub, 'post', post.id))) return c.json<TriggerResponse>({}, 200);

  try {
    const text = `${post.title}\n\n${post.selftext ?? ''}`.trim();
    const verdict = await runTriage({
      subredditName: sub,
      contentId: post.id,
      contentText: text,
      contentKind: 'post',
      authorName: author,
    });
    await persistVerdict(sub, post.id, verdict);
    if (verdict.verdict !== 'approve') {
      await maybeAnnotate(sub, author, post.id, verdict);
    }
    console.log(
      `[modsense] new-post triage r/${sub} ${post.id}: ${verdict.verdict} (${verdict.confidence}) ${verdict.ruleId}`
    );
  } catch (err) {
    console.warn(`[modsense] post-submit triage failed:`, err);
  }
  return c.json<TriggerResponse>({}, 200);
});

triggers.post('/mod-action', async (c) => {
  const input = await c.req.json<OnModActionRequest>();
  try {
    await recordModAction(input);
  } catch (err) {
    console.warn('[modsense] recordModAction failed:', err);
  }
  return c.json<TriggerResponse>({}, 200);
});

async function bootstrapSub(subName: string): Promise<void> {
  await ensureRulesStub(subName);
  await ensureDriftReportStub(subName);
  await refreshRulesCache(subName);
}

async function ensureRulesStub(subName: string): Promise<void> {
  const pagePath =
    (await settings.get<string>('rules_wiki_page')) || 'modsense/rules';
  try {
    await reddit.getWikiPage(subName, pagePath);
    return;
  } catch {
    // page missing — fall through to create
  }
  try {
    await reddit.createWikiPage({
      subredditName: subName,
      page: pagePath,
      content: defaultRulesStub(),
      reason: 'ModSense bootstrap: rules page',
    });
    await listWikiPage(subName, pagePath);
  } catch (e) {
    console.warn(
      `[modsense] could not create rules stub at r/${subName}/wiki/${pagePath}: ${String(e)}. ` +
        `If wiki is disabled for this subreddit, enable it at ` +
        `https://old.reddit.com/r/${subName}/about/edit/#wiki and re-run "Refresh ModSense rules cache".`
    );
  }
}

async function ensureDriftReportStub(subName: string): Promise<void> {
  try {
    await reddit.getWikiPage(subName, 'modsense/drift-report');
    return;
  } catch {
    // page missing — fall through to create
  }
  try {
    await reddit.createWikiPage({
      subredditName: subName,
      page: 'modsense/drift-report',
      content:
        '# ModSense rule-drift report\n\nWeekly audit will populate this page every Monday 06:00 UTC.\n',
      reason: 'ModSense bootstrap: drift report',
    });
    await listWikiPage(subName, 'modsense/drift-report');
  } catch (e) {
    console.warn(
      `[modsense] could not create drift report stub: ${String(e)}`
    );
  }
}

async function listWikiPage(subName: string, page: string): Promise<void> {
  try {
    await reddit.updateWikiPageSettings({
      subredditName: subName,
      page,
      listed: true,
      permLevel: 0,
    });
  } catch (e) {
    console.warn(
      `[modsense] could not list wiki page r/${subName}/wiki/${page}: ${String(e)}`
    );
  }
}

async function maybeAnnotate(
  sub: string,
  username: string,
  redditId: string,
  verdict: TriageVerdict
): Promise<void> {
  if (verdict.verdict === 'approve') return;
  const threshold =
    (await settings.get<'low' | 'medium' | 'high'>('triage_min_severity')) ??
    'medium';
  if (!meetsThreshold(verdict, threshold)) return;
  await attachModNote({
    subredditName: sub,
    username,
    redditId,
    verdict,
  });
}

function defaultRulesStub(): string {
  return [
    '# Community rules',
    '',
    'Edit this page to list your subreddit\'s rules. ModSense uses each section as a separate rule.',
    '',
    '## Rule 1: Be respectful',
    '',
    'No personal attacks, slurs, or harassment. Critique ideas, not people.',
    '',
    '## Rule 2: Stay on topic',
    '',
    'Posts and comments should relate to this community\'s topic.',
    '',
    '## Rule 3: No spam or self-promotion',
    '',
    'Do not post advertisements, affiliate links, or low-effort engagement bait.',
    '',
  ].join('\n');
}

