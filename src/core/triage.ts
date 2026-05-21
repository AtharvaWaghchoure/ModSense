import { reddit, redis, settings } from '@devvit/web/server';
import { generate } from './gemini';
import { getCachedRules, rulesAsContext, type Rule } from './rules';

export type TriageVerdict = {
  verdict: 'remove' | 'review' | 'approve';
  ruleId: string;
  quoteFromRule: string;
  reasoning: string;
  confidence: 'low' | 'medium' | 'high';
};

export type TriageInput = {
  subredditName: string;
  contentId: string;
  contentText: string;
  contentKind: 'comment' | 'post';
  authorName: string;
  postContext?: string;
  autoModReason?: string;
};

const TRIAGE_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['remove', 'review', 'approve'] },
    ruleId: { type: 'string' },
    quoteFromRule: { type: 'string' },
    reasoning: { type: 'string' },
    confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
  },
  required: ['verdict', 'ruleId', 'quoteFromRule', 'reasoning', 'confidence'],
};

const SYSTEM_INSTRUCTION = [
  'You are ModSense, an assistant that evaluates Reddit content against a specific subreddit\'s rules.',
  'Be conservative: prefer "review" over "remove" when ambiguous.',
  'Never invent a rule. quoteFromRule MUST be verbatim text taken from the rules provided — do not paraphrase.',
  'If no rule applies, set verdict="approve", ruleId="", quoteFromRule="", reasoning="no violation detected", confidence="high".',
  'Output strictly the JSON object matching the schema.',
].join('\n');

const VERDICT_KEY = (sub: string, id: string) => `verdict:${sub}:${id}`;
const DEDUPE_KEY = (sub: string, kind: string, id: string) =>
  `seen:${kind}:${sub}:${id}`;

export async function shouldTriage(
  subName: string,
  contentKind: 'comment' | 'post',
  contentId: string
): Promise<boolean> {
  const enabled = await settings.get<boolean>('enable_triage');
  if (enabled === false) return false;

  const dedupe = DEDUPE_KEY(subName, contentKind, contentId);
  const existing = await redis.get(dedupe);
  if (existing) return false;
  await redis.set(dedupe, '1', { expiration: new Date(Date.now() + 86_400_000) });
  return true;
}

export async function runTriage(input: TriageInput): Promise<TriageVerdict> {
  const rules = await getCachedRules(input.subredditName);
  return triageWithRules(input, rules);
}

async function triageWithRules(
  input: TriageInput,
  rules: Rule[]
): Promise<TriageVerdict> {
  if (rules.length === 0) {
    return {
      verdict: 'review',
      ruleId: '',
      quoteFromRule: '',
      reasoning: 'no rules configured for this subreddit',
      confidence: 'low',
    };
  }

  const prompt = [
    'Subreddit rules:',
    rulesAsContext(rules),
    '',
    input.postContext ? `Parent post context: ${input.postContext}` : '',
    input.autoModReason
      ? `AutoMod removed this with reason: ${input.autoModReason}`
      : '',
    '',
    `${input.contentKind === 'post' ? 'Post' : 'Comment'} by u/${input.authorName}:`,
    '"""',
    input.contentText.slice(0, 4000),
    '"""',
    '',
    'Evaluate against the rules. Respond with JSON matching the schema.',
  ]
    .filter(Boolean)
    .join('\n');

  return generate<TriageVerdict>(prompt, {
    systemInstruction: SYSTEM_INSTRUCTION,
    schema: TRIAGE_SCHEMA,
    temperature: 0.1,
    maxOutputTokens: 600,
  });
}

export async function persistVerdict(
  subName: string,
  contentId: string,
  verdict: TriageVerdict
): Promise<void> {
  await redis.set(VERDICT_KEY(subName, contentId), JSON.stringify(verdict), {
    expiration: new Date(Date.now() + 30 * 86_400_000),
  });
}

export async function getVerdict(
  subName: string,
  contentId: string
): Promise<TriageVerdict | null> {
  const raw = await redis.get(VERDICT_KEY(subName, contentId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as TriageVerdict;
  } catch {
    return null;
  }
}

export function meetsThreshold(
  verdict: TriageVerdict,
  threshold: 'low' | 'medium' | 'high'
): boolean {
  const rank = { low: 0, medium: 1, high: 2 } as const;
  return rank[verdict.confidence] >= rank[threshold];
}

export async function attachModNote(opts: {
  subredditName: string;
  username: string;
  redditId: string;
  verdict: TriageVerdict;
}): Promise<void> {
  const note = renderNote(opts.verdict);
  try {
    await reddit.addModNote({
      subreddit: opts.subredditName,
      user: opts.username,
      note: note.slice(0, 250),
      redditId: opts.redditId as `t1_${string}` | `t3_${string}`,
    });
  } catch (err) {
    console.warn('[modsense] addModNote failed:', err);
  }
}

function renderNote(v: TriageVerdict): string {
  const prefix =
    v.verdict === 'remove'
      ? 'ModSense: likely violation'
      : v.verdict === 'review'
        ? 'ModSense: needs review'
        : 'ModSense: ok';
  const rule = v.ruleId ? ` [${v.ruleId}]` : '';
  const tail = v.quoteFromRule ? ` — "${v.quoteFromRule}"` : '';
  return `${prefix}${rule}${tail}`;
}
