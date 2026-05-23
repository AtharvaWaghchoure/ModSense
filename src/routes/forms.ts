import { Hono } from 'hono';
import type { UiResponse } from '@devvit/web/shared';
import { context } from '@devvit/web/server';
import { isT1, isT3 } from '@devvit/shared-types/tid.js';
import { handleNuke, handleNukePost } from '../core/nuke';
import {
  applyRestorativeRemoval,
  renderModmailBody,
} from '../core/restorative';

type NukeFormValues = {
  remove?: boolean;
  lock?: boolean;
  skipDistinguished?: boolean;
  targetId?: string;
};

type RestorativeFormValues = {
  targetId?: string;
  recipient?: string;
  ruleQuote?: string;
  explanation?: string;
  rewrite?: string;
  sendModmail?: boolean;
  lock?: boolean;
};

export const forms = new Hono();

const normalizeValues = (values: NukeFormValues) => ({
  remove: Boolean(values.remove),
  lock: Boolean(values.lock),
  skipDistinguished: Boolean(values.skipDistinguished),
});

const getTargetId = (values: NukeFormValues) => {
  if (typeof values.targetId === 'string' && values.targetId.trim()) {
    return values.targetId.trim();
  }
  return context.postId;
};

forms.post('/mop-comment-submit', async (c) => {
  const values = await c.req.json<NukeFormValues>();
  const normalized = normalizeValues(values);

  if (!normalized.lock && !normalized.remove) {
    return c.json<UiResponse>(
      { showToast: 'You must select either lock or remove.' },
      200
    );
  }

  const targetId = getTargetId(values);
  if (!isT1(targetId)) {
    console.error('targetId is not a T1', targetId);
    return c.json<UiResponse>(
      { showToast: 'Mop failed! Please try again later.' },
      200
    );
  }

  const result = await handleNuke({
    ...normalized,
    commentId: targetId,
    subredditId: context.subredditId,
  });

  return c.json<UiResponse>(
    {
      showToast: `${result.success ? 'Success' : 'Failed'} : ${result.message}`,
    },
    200
  );
});

forms.post('/mop-post-submit', async (c) => {
  const values = await c.req.json<NukeFormValues>();
  const normalized = normalizeValues(values);

  if (!normalized.lock && !normalized.remove) {
    return c.json<UiResponse>(
      { showToast: 'You must select either lock or remove.' },
      200
    );
  }

  const targetId = getTargetId(values);
  if (!isT3(targetId)) {
    console.error('targetId is not a T3', targetId);
    return c.json<UiResponse>(
      { showToast: 'Mop failed! Please try again later.' },
      200
    );
  }

  const result = await handleNukePost({
    ...normalized,
    postId: targetId,
    subredditId: context.subredditId,
  });

  return c.json<UiResponse>(
    {
      showToast: `${result.success ? 'Success' : 'Failed'} : ${result.message}`,
    },
    200
  );
});

forms.post('/restorative-remove-submit', async (c) => {
  const values = await c.req.json<RestorativeFormValues>();
  const subName = context.subredditName;
  const targetId = values.targetId?.trim();
  const recipient = values.recipient?.trim();

  if (!subName || !targetId || !isT1(targetId) || !recipient) {
    return c.json<UiResponse>(
      { showToast: 'Restorative removal: missing target or recipient.' },
      200
    );
  }

  const draft = {
    ruleId: '',
    ruleQuote: (values.ruleQuote ?? '').trim(),
    explanation: (values.explanation ?? '').trim(),
    rewrite: (values.rewrite ?? '').trim(),
  };
  if (!draft.explanation) {
    return c.json<UiResponse>(
      { showToast: 'Explanation cannot be empty.' },
      200
    );
  }

  const body = renderModmailBody(draft, subName);
  const result = await applyRestorativeRemoval({
    subredditName: subName,
    commentId: targetId,
    modmailBody: body,
    recipient,
    sendModmail: Boolean(values.sendModmail),
    lock: Boolean(values.lock),
  });

  return c.json<UiResponse>(
    { showToast: result.message },
    200
  );
});
