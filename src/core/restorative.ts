import { reddit } from '@devvit/web/server';
import { generate } from './gemini';
import { getCachedRules, rulesAsContext } from './rules';

export type RestorativeDraft = {
  ruleId: string;
  ruleQuote: string;
  explanation: string;
  rewrite: string;
};

const DRAFT_SCHEMA = {
  type: 'object',
  properties: {
    ruleId: { type: 'string' },
    ruleQuote: { type: 'string' },
    explanation: { type: 'string' },
    rewrite: { type: 'string' },
  },
  required: ['ruleId', 'ruleQuote', 'explanation', 'rewrite'],
};

const SYSTEM = [
  'You are ModSense, helping a moderator craft a restorative removal message.',
  'Your tone is calm, respectful, and educational. You speak directly to the user.',
  'ruleQuote MUST be verbatim text taken from the rules provided — never paraphrase or invent.',
  'explanation: 2-4 sentences explaining specifically how the user\'s comment violated the cited rule. No condescension.',
  'rewrite: a SHORT example (under 60 words) showing how the same idea could be expressed in compliance with the rule. If the comment is unsalvageable (e.g., pure spam or harassment), set rewrite to "" (empty string).',
  'Output strictly the JSON object matching the schema.',
].join('\n');

export async function draftRestorativeMessage(opts: {
  subredditName: string;
  contentText: string;
  contentKind: 'comment' | 'post';
  authorName: string;
  priorRuleId?: string;
  priorReasoning?: string;
}): Promise<RestorativeDraft> {
  const rules = await getCachedRules(opts.subredditName);
  if (rules.length === 0) {
    return {
      ruleId: '',
      ruleQuote: '',
      explanation:
        'No subreddit rules are configured for ModSense. Edit modsense/rules in the wiki, then refresh the rules cache.',
      rewrite: '',
    };
  }

  const focus = opts.priorRuleId
    ? `\nA prior triage flagged rule id=${opts.priorRuleId}. Prefer that rule if it still applies.`
    : '';
  const reasoning = opts.priorReasoning
    ? `\nPrior reasoning: ${opts.priorReasoning}`
    : '';

  const prompt = [
    'Subreddit rules:',
    rulesAsContext(rules),
    focus,
    reasoning,
    '',
    `${opts.contentKind === 'post' ? 'Post' : 'Comment'} by u/${opts.authorName}:`,
    '"""',
    opts.contentText.slice(0, 4000),
    '"""',
    '',
    'Draft a restorative removal message. Respond with JSON matching the schema.',
  ]
    .filter(Boolean)
    .join('\n');

  return generate<RestorativeDraft>(prompt, {
    systemInstruction: SYSTEM,
    schema: DRAFT_SCHEMA,
    temperature: 0.3,
    maxOutputTokens: 800,
  });
}

export function renderModmailBody(draft: RestorativeDraft, subName: string): string {
  const parts: string[] = [];
  parts.push(`Hi — your contribution in r/${subName} was removed by the moderators.`);
  parts.push('');
  if (draft.ruleQuote) {
    parts.push(`**Rule cited:** "${draft.ruleQuote}"`);
    parts.push('');
  }
  parts.push(draft.explanation);
  if (draft.rewrite && draft.rewrite.trim().length > 0) {
    parts.push('');
    parts.push('**You could rephrase like this:**');
    parts.push('> ' + draft.rewrite.replace(/\n/g, '\n> '));
  }
  parts.push('');
  parts.push('If you think this was a mistake, reply to this message and a moderator will take another look.');
  return parts.join('\n');
}

export async function applyRestorativeRemoval(opts: {
  subredditName: string;
  commentId: `t1_${string}`;
  modmailBody: string;
  recipient: string;
  sendModmail: boolean;
  lock: boolean;
}): Promise<{ success: boolean; message: string }> {
  try {
    const comment = await reddit.getCommentById(opts.commentId);
    if (!comment.removed) await comment.remove();
    if (opts.lock && !comment.locked) await comment.lock();

    if (opts.sendModmail && opts.recipient && opts.recipient !== '[deleted]') {
      await reddit.modMail.createConversation({
        subredditName: opts.subredditName,
        to: opts.recipient,
        subject: 'About your removed comment',
        body: opts.modmailBody,
      });
    }
    return { success: true, message: 'Comment removed; modmail sent.' };
  } catch (err) {
    console.error('[modsense] applyRestorativeRemoval failed:', err);
    return {
      success: false,
      message: 'Failed to remove or send modmail. See server logs.',
    };
  }
}
