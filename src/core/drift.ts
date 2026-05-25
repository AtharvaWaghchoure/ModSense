import { reddit, redis, settings } from '@devvit/web/server';
import type { OnModActionRequest } from '@devvit/web/shared';
import { generate } from './gemini';
import { getCachedRules, type Rule } from './rules';
import { getVerdict } from './triage';

const REMOVALS_KEY = (sub: string) => `removals:${sub}`;
const REPORT_PAGE = 'modsense/drift-report';

type RemovalRecord = {
  action: string;
  targetId: string;
  authorName: string;
  moderator: string;
  body: string;
  title?: string;
  removedAt: number;
};

const REMOVAL_ACTIONS = new Set([
  'removelink',
  'removecomment',
  'spamlink',
  'spamcomment',
]);

export async function recordModAction(input: OnModActionRequest): Promise<void> {
  const sub = input.subreddit?.name;
  const action = input.action;
  if (!sub || !action || !REMOVAL_ACTIONS.has(action)) return;

  const target = input.targetComment ?? input.targetPost;
  if (!target) return;

  const isComment = Boolean(input.targetComment);
  const detail: RemovalRecord = {
    action,
    targetId: target.id,
    authorName:
      input.targetUser?.name ??
      (isComment ? input.targetComment?.author : undefined) ??
      'unknown',
    moderator: input.moderator?.name ?? 'unknown',
    body: (isComment
      ? input.targetComment?.body ?? ''
      : (input.targetPost?.title ?? '') +
        (input.targetPost?.selftext ? '\n' + input.targetPost.selftext : '')
    ).slice(0, 600),
    ...(input.targetPost?.title ? { title: input.targetPost.title } : {}),
    removedAt: Date.now(),
  };

  await redis.zAdd(REMOVALS_KEY(sub), {
    score: detail.removedAt,
    member: JSON.stringify(detail),
  });
}

export async function runDriftAudit(
  subName: string
): Promise<{ ruleCount: number; removalCount: number }> {
  const enabled = await settings.get<boolean>('enable_drift_audit');
  if (enabled === false) {
    console.log(`[modsense] drift audit disabled for r/${subName}`);
    return { ruleCount: 0, removalCount: 0 };
  }

  const now = Date.now();
  const since = now - 7 * 86_400_000;

  const rawRange = await redis.zRange(REMOVALS_KEY(subName), since, now, {
    by: 'score',
  });
  const removals: RemovalRecord[] = [];
  for (const entry of rawRange) {
    try {
      removals.push(JSON.parse(entry.member) as RemovalRecord);
    } catch {
      // skip malformed
    }
  }

  const rules = await getCachedRules(subName);
  if (rules.length === 0) {
    await writeReport(
      subName,
      [
        '# ModSense rule-drift report',
        '',
        `_Generated ${new Date(now).toISOString()}_`,
        '',
        '**No rules are configured.** Edit your rules wiki page and run "Refresh ModSense rules cache" from the subreddit menu.',
        '',
      ].join('\n')
    );
    return { ruleCount: 0, removalCount: removals.length };
  }

  const byRule = new Map<string, RemovalRecord[]>();
  const unclassified: RemovalRecord[] = [];
  for (const r of removals) {
    const verdict = await getVerdict(subName, r.targetId);
    const ruleId = verdict?.ruleId;
    if (ruleId && rules.some((rl) => rl.id === ruleId)) {
      const arr = byRule.get(ruleId) ?? [];
      arr.push(r);
      byRule.set(ruleId, arr);
    } else {
      unclassified.push(r);
    }
  }

  const analyses = await analyzeDriftBatch(rules, byRule);
  const sections: string[] = [];
  for (const rule of rules) {
    const examples = byRule.get(rule.id) ?? [];
    sections.push(renderRuleSection(rule, examples, analyses[rule.id]));
  }

  const report = renderReport({
    subName,
    generatedAt: now,
    sections,
    totalRemovals: removals.length,
    unclassifiedCount: unclassified.length,
    unclassifiedExamples: unclassified.slice(0, 5),
  });
  await writeReport(subName, report);

  return { ruleCount: rules.length, removalCount: removals.length };
}

async function analyzeDriftBatch(
  rules: Rule[],
  byRule: Map<string, RemovalRecord[]>
): Promise<Record<string, string>> {
  const rulesWithRemovals = rules.filter(
    (r) => (byRule.get(r.id) ?? []).length > 0
  );
  if (rulesWithRemovals.length === 0) return {};

  const SCHEMA = {
    type: 'object',
    properties: {
      analyses: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            ruleId: { type: 'string' },
            analysis: { type: 'string' },
          },
          required: ['ruleId', 'analysis'],
        },
      },
    },
    required: ['analyses'],
  };

  const ruleBlocks = rulesWithRemovals
    .map((rule) => {
      const sample = (byRule.get(rule.id) ?? []).slice(0, 5);
      return [
        `### Rule id=${rule.id}: ${rule.title}`,
        `Body: ${rule.body || '(no body)'}`,
        '',
        `Recent removals attributed to this rule:`,
        ...sample.map(
          (e, i) =>
            `${i + 1}. by u/${e.authorName}, action=${e.action}\n   "${e.body.replace(/\s+/g, ' ').slice(0, 240)}"`
        ),
      ].join('\n');
    })
    .join('\n\n');

  const prompt = [
    'You are auditing several subreddit rules against recent enforcement. For each rule below, judge whether the wiki text still describes what is actually being removed under it.',
    '',
    ruleBlocks,
    '',
    'For each rule, write a 3-5 sentence analysis covering:',
    '1) Alignment (rule wording matches enforcement) or drift (it does not).',
    '2) If drift exists, name the specific gap and suggest one concrete wording change.',
    '3) Quote the rule text and 1 representative removal to support your point.',
    'Be terse and constructive. Use the exact ruleId from each section.',
    'Respond as JSON matching the schema.',
  ].join('\n');

  try {
    const result = await generate<{
      analyses: Array<{ ruleId: string; analysis: string }>;
    }>(prompt, {
      temperature: 0.3,
      maxOutputTokens: 3000,
      schema: SCHEMA,
    });
    const out: Record<string, string> = {};
    for (const item of result.analyses) {
      out[item.ruleId] = item.analysis;
    }
    return out;
  } catch (err) {
    console.warn('[modsense] analyzeDriftBatch failed:', err);
    const out: Record<string, string> = {};
    for (const r of rulesWithRemovals) {
      out[r.id] = `_Analysis unavailable: ${String(err).slice(0, 160)}_`;
    }
    return out;
  }
}

function renderRuleSection(
  rule: Rule,
  examples: RemovalRecord[],
  analysis: string | undefined
): string {
  if (examples.length === 0) {
    return [
      `### ${rule.title || rule.id}`,
      '',
      '_No removals attributed in the last 7 days._',
      '',
    ].join('\n');
  }
  return [
    `### ${rule.title || rule.id}`,
    `_${examples.length} removal(s) in the last 7 days_`,
    '',
    (analysis ?? '_No analysis._').trim(),
    '',
  ].join('\n');
}

function renderReport(opts: {
  subName: string;
  generatedAt: number;
  sections: string[];
  totalRemovals: number;
  unclassifiedCount: number;
  unclassifiedExamples: RemovalRecord[];
}): string {
  const lines: string[] = [];
  lines.push('# ModSense rule-drift report');
  lines.push('');
  lines.push(`_Generated ${new Date(opts.generatedAt).toISOString()} for r/${opts.subName}_`);
  lines.push('');
  lines.push(
    `**${opts.totalRemovals} removal(s)** recorded by ModSense in the last 7 days. ${opts.unclassifiedCount} could not be attributed to a specific rule.`
  );
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('## Per-rule analysis');
  lines.push('');
  lines.push(...opts.sections);
  lines.push('## Unclassified removals');
  lines.push('');
  if (opts.unclassifiedCount === 0) {
    lines.push('_None._');
  } else {
    lines.push(
      `_${opts.unclassifiedCount} removal(s) lacked a ModSense triage verdict. Sample:_`
    );
    lines.push('');
    for (const e of opts.unclassifiedExamples) {
      lines.push(
        `- by u/${e.authorName} (${e.action}): "${e.body.replace(/\s+/g, ' ').slice(0, 160)}"`
      );
    }
  }
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push(
    '_This page is automatically regenerated every Monday at 06:00 UTC. Run "Run rule-drift audit now" from the subreddit menu to refresh on demand._'
  );
  return lines.join('\n');
}

async function writeReport(subName: string, content: string): Promise<void> {
  try {
    await reddit.updateWikiPage({
      subredditName: subName,
      page: REPORT_PAGE,
      content,
      reason: 'ModSense rule-drift audit',
    });
    console.log(
      `[modsense] writeReport update succeeded for r/${subName}/wiki/${REPORT_PAGE} (${content.length} bytes)`
    );
  } catch (err) {
    console.warn(`[modsense] updateWikiPage failed, trying create:`, err);
    try {
      await reddit.createWikiPage({
        subredditName: subName,
        page: REPORT_PAGE,
        content,
        reason: 'ModSense rule-drift audit (initial)',
      });
      console.log(
        `[modsense] writeReport create succeeded for r/${subName}/wiki/${REPORT_PAGE} (${content.length} bytes)`
      );
    } catch (err2) {
      console.error(`[modsense] writeReport failed entirely:`, err2);
      throw err2;
    }
  }
  try {
    await reddit.updateWikiPageSettings({
      subredditName: subName,
      page: REPORT_PAGE,
      listed: true,
      permLevel: 0,
    });
  } catch (err) {
    console.warn(`[modsense] could not set wiki page listed:true:`, err);
  }
}
