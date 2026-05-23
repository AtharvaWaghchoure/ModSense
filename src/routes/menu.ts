import { Hono } from 'hono';
import type { MenuItemRequest, UiResponse } from '@devvit/web/shared';
import type { FormField } from '@devvit/shared-types/shared/form.js';
import { context, reddit } from '@devvit/web/server';
import { isT1 } from '@devvit/shared-types/tid.js';
import { draftRestorativeMessage } from '../core/restorative';
import { getVerdict } from '../core/triage';
import { refreshRulesCache } from '../core/rules';
import { runDriftAudit } from '../core/drift';

export const menu = new Hono();

const buildNukeFields = (targetId: string): FormField[] => [
  {
    name: 'targetId',
    label: 'Target ID',
    type: 'string',
    helpText: 'Auto-filled from the selected item.',
    required: true,
    defaultValue: targetId,
  },
  {
    name: 'remove',
    label: 'Remove comments',
    type: 'boolean',
    defaultValue: true,
  },
  {
    name: 'lock',
    label: 'Lock comments',
    type: 'boolean',
    defaultValue: false,
  },
  {
    name: 'skipDistinguished',
    label: 'Skip distinguished comments',
    type: 'boolean',
    defaultValue: false,
  },
];

const buildNukeForm = (title: string, targetId: string) => ({
  fields: buildNukeFields(targetId),
  title,
  acceptLabel: 'Mop',
  cancelLabel: 'Cancel',
});

menu.post('/mop-comment', async (c) => {
  const request = await c.req.json<MenuItemRequest>();
  return c.json<UiResponse>(
    {
      showForm: {
        name: 'mopComment',
        form: buildNukeForm('Mop Comments', request.targetId),
      },
    },
    200
  );
});

menu.post('/mop-post', async (c) => {
  const request = await c.req.json<MenuItemRequest>();
  return c.json<UiResponse>(
    {
      showForm: {
        name: 'mopPost',
        form: buildNukeForm('Mop Post Comments', request.targetId),
      },
    },
    200
  );
});

menu.post('/restorative-remove', async (c) => {
  const request = await c.req.json<MenuItemRequest>();
  const targetId = request.targetId;
  const subName = context.subredditName;

  if (!subName || !isT1(targetId)) {
    return c.json<UiResponse>(
      { showToast: 'Restorative removal only works on comments.' },
      200
    );
  }

  try {
    const comment = await reddit.getCommentById(targetId);
    const prior = await getVerdict(subName, targetId);
    const draft = await draftRestorativeMessage({
      subredditName: subName,
      contentText: comment.body,
      contentKind: 'comment',
      authorName: comment.authorName,
      ...(prior?.ruleId ? { priorRuleId: prior.ruleId } : {}),
      ...(prior?.reasoning ? { priorReasoning: prior.reasoning } : {}),
    });

    return c.json<UiResponse>(
      {
        showForm: {
          name: 'restorativeRemove',
          form: {
            title: 'Restorative removal',
            acceptLabel: 'Remove and send modmail',
            cancelLabel: 'Cancel',
            fields: [
              {
                name: 'targetId',
                label: 'Comment ID',
                type: 'string',
                defaultValue: targetId,
                disabled: true,
                required: true,
              },
              {
                name: 'recipient',
                label: 'User',
                type: 'string',
                defaultValue: comment.authorName,
                disabled: true,
                required: true,
              },
              {
                name: 'ruleQuote',
                label: 'Rule cited (verbatim from wiki)',
                type: 'paragraph',
                defaultValue: draft.ruleQuote,
                helpText: 'Edit only if Gemini misquoted the rule.',
              },
              {
                name: 'explanation',
                label: 'Personalized explanation',
                type: 'paragraph',
                defaultValue: draft.explanation,
                helpText: 'Edit freely. Tone should be respectful and educational.',
              },
              {
                name: 'rewrite',
                label: 'Suggested compliant rewrite (optional)',
                type: 'paragraph',
                defaultValue: draft.rewrite,
                helpText: 'Leave empty if the content is unsalvageable.',
              },
              {
                name: 'sendModmail',
                label: 'Send modmail to user',
                type: 'boolean',
                defaultValue: true,
              },
              {
                name: 'lock',
                label: 'Lock comment thread',
                type: 'boolean',
                defaultValue: false,
              },
            ],
          },
        },
      },
      200
    );
  } catch (err) {
    console.error('[modsense] restorative-remove menu failed:', err);
    return c.json<UiResponse>(
      { showToast: 'Could not draft removal message. Check API key + rules wiki.' },
      200
    );
  }
});

menu.post('/refresh-rules', async (c) => {
  const subName = context.subredditName;
  if (!subName) {
    return c.json<UiResponse>({ showToast: 'No subreddit context.' }, 200);
  }
  try {
    const rules = await refreshRulesCache(subName);
    return c.json<UiResponse>(
      {
        showToast: `Rules cache rebuilt: ${rules.length} rule(s) loaded from wiki.`,
      },
      200
    );
  } catch (err) {
    console.error('[modsense] refresh-rules failed:', err);
    return c.json<UiResponse>(
      { showToast: 'Rules refresh failed. Check server logs.' },
      200
    );
  }
});

menu.post('/run-drift-audit', async (c) => {
  console.log('[modsense] run-drift-audit menu invoked');
  const subName = context.subredditName;
  if (!subName) {
    console.warn('[modsense] run-drift-audit: no subreddit context');
    return c.json<UiResponse>({ showToast: 'No subreddit context.' }, 200);
  }
  console.log(`[modsense] run-drift-audit starting for r/${subName}`);
  try {
    const result = await runDriftAudit(subName);
    console.log(
      `[modsense] run-drift-audit done: ${result.ruleCount} rule(s), ${result.removalCount} removal(s)`
    );
    return c.json<UiResponse>(
      {
        showToast: `Drift audit complete: ${result.ruleCount} rule(s), ${result.removalCount} removal(s). See wiki/modsense/drift-report.`,
      },
      200
    );
  } catch (err) {
    console.error('[modsense] run-drift-audit failed:', err);
    return c.json<UiResponse>(
      { showToast: `Drift audit failed: ${String(err).slice(0, 80)}` },
      200
    );
  }
});
