# ModSense — Rule-aware mod queue copilot

ModSense reads your subreddit's actual rules and helps moderators apply them consistently. Three integrated capabilities, one app, one settings screen.

## What it does

**1. Contextual triage** — Every new comment, every new post, and every AutoMod-filtered item is evaluated against the verbatim text of your subreddit's rules (read directly from your wiki). When the verdict reaches the configured confidence threshold, ModSense writes a `ModNote` on the user citing the specific rule and a quote from it. Never auto-removes.

**2. Restorative removal** — Right-click any comment → "Restorative removal". A form opens with:
- The cited rule, **verbatim** from the wiki (no hallucination — pulled by ID, not paraphrased)
- A personalized explanation referencing the user's specific comment
- A short compliant rewrite, or empty if unsalvageable

The mod edits if they want, then submits. The comment is removed and a respectful modmail is sent to the user, inviting appeal.

**3. Rule-drift audit** — Every Monday at 06:00 UTC (or on-demand from the subreddit menu), ModSense looks at the last 7 days of removals, clusters them by which rule was cited, and asks Gemini: *"Does each rule's wiki text still describe what's being removed under it?"* The report is written to `r/<sub>/wiki/modsense/drift-report` with per-rule alignment/drift analyses and concrete wording suggestions.

## Why this matters

Three pain points that AutoMod, Toolbox, and Reddit's native tools don't solve:

- **Removal explanations are templated and impersonal.** Mods either type the same rationale daily or send canned reasons. Users repeat the same mistakes.
- **Mods leave the queue to check user history and reread rules.** 84% of moderators do this for every nontrivial decision ([CHI '26 modqueue study](https://arxiv.org/abs/2509.07314)).
- **Wikis go stale.** Enforcement evolves; the rule text doesn't. New mods inherit ambiguity. No tool audits the gap.

ModSense touches all three with one shared infrastructure: rule retrieval (verbatim) + LLM reasoning + Devvit's unique trigger surface (especially `onAutomoderatorFilterPost`, which doesn't exist in PRAW).

## First-time setup for a subreddit

1. Install the app on your sub.
2. **Make sure wiki is enabled** for your sub (Mod Tools → Community Settings → Wiki → "Mod editing only" or more permissive). New private subs default to wiki-disabled.
3. Open **Mod Tools → Apps → ModSense → Settings** on your sub. Paste a free Gemini API key from [aistudio.google.com](https://aistudio.google.com) into the **Gemini API key** field. Until this is set, triage / restorative removal / drift audit will fail with a clear error. Note: due to a Devvit platform constraint, subreddit-scoped settings cannot be marked secret — the key is visible to every moderator of the sub. Treat it as a shared community resource (and rotate the key if the mod team changes).
4. ModSense bootstraps `<sub>/wiki/modsense/rules` with a 3-rule template. Edit this page — each `## heading` is treated as a separate rule.
5. From the subreddit menu → "Refresh ModSense rules cache" (rebuilds Redis from the wiki).
6. Optional settings on the same page:
   - `rules_wiki_page` — default `modsense/rules`. Point at any wiki page you already use.
   - `enable_triage` — on/off.
   - `triage_min_severity` — minimum confidence (low/medium/high) before writing a ModNote.
   - `enable_drift_audit` — on/off (controls the weekly scheduler).

## Install (for developers)

```bash
# Once: log in and scaffold (already done if you're reading this in the project)
npx devvit login

# Develop on your test sub
npx devvit playtest <your-sub-name>

# Publish for review and public install
npx devvit upload
```

ModSense uses a **per-subreddit Gemini key** — each mod team brings their own free key from [aistudio.google.com](https://aistudio.google.com). Nothing is set via CLI; the key is configured per-install in the subreddit's app settings (see above). This keeps usage cost on each community rather than the app developer.

## Architecture

```
src/
├── index.ts                   # Hono server: /api, /internal/{menu,form,triggers,scheduler}
├── core/
│   ├── gemini.ts              # Gemini 2.5 Flash + gemini-embedding-001 (with retry-backoff)
│   ├── rules.ts               # wiki → parsed rules → Redis cache + embeddings
│   ├── triage.ts              # Pillar 1: structured verdict + ModNote
│   ├── restorative.ts         # Pillar 2: draft + apply restorative removal
│   ├── drift.ts               # Pillar 3: record removals + weekly batched audit
│   └── nuke.ts                # (template's bulk comment-mop, kept for usefulness)
└── routes/
    ├── triggers.ts            # onAppInstall, onAutomoderatorFilter{Post,Comment}, onCommentSubmit, onPostSubmit, onModAction
    ├── menu.ts                # 5 mod menu actions
    ├── forms.ts               # 3 form submission handlers
    ├── scheduler.ts           # weekly_drift_audit
    └── api.ts                 # (stub for future webview)
```

### What's stored in Redis
- `rules:<sub>:list` — parsed rules JSON (refreshed on demand or at install)
- `rules:<sub>:embeddings` — per-rule embeddings (reserved for future semantic retrieval at scale)
- `verdict:<sub>:<thingId>` — ModSense triage verdict for each post/comment (30-day TTL)
- `removals:<sub>` — sorted set of removed-content records, indexed by timestamp, for drift audit input
- `seen:<kind>:<sub>:<id>` — trigger dedupe (triggers are guaranteed at-least-once)

### What we ask Gemini
- **Triage:** `gemini-2.5-flash` with `responseSchema` for a `{verdict, ruleId, quoteFromRule, reasoning, confidence}` JSON object. Thinking disabled (`thinkingBudget: 0`) for deterministic structured output.
- **Restorative draft:** `gemini-2.5-flash` for `{ruleId, ruleQuote, explanation, rewrite}`. System prompt enforces verbatim rule citation and respectful tone.
- **Drift audit (batched):** one call per audit, analyzing all rules with their attributed removals together.
- **Embeddings:** `gemini-embedding-001`, stored in Redis hash for future semantic retrieval (unused in v1).

### Anti-hallucination guards
- `quoteFromRule` and `ruleQuote` must be verbatim from the wiki — system prompt is explicit
- Mod approval gate on restorative removal (form is editable before submit)
- ModNote-only on triage (never auto-removes)
- Confidence threshold setting — sub can require `medium` or `high` before any note is written

## Demo walkthrough

1. **Triage in action.** A user comments something rule-breaking. Playtest log: `[modsense] new-comment triage … remove (high) <ruleId>`. Open the user's profile → ModNotes shows ModSense's note with rule ID and the verbatim rule quote.
2. **Restorative removal.** Three-dot menu on the comment → "Restorative removal". Form pre-populates with cited rule + explanation + compliant rewrite. Submit. Comment is removed; modmail lands in the user's inbox with a respectful explanation and a "reply if mistake" CTA.
3. **Drift audit.** Subreddit menu → "Run rule-drift audit now". Visit `r/<sub>/wiki/modsense/drift-report` for the per-rule analysis. Runs automatically every Monday 06:00 UTC.

## Known limitations & future work

- **Per-installation Devvit fetch quota.** Heavy testing or a single sudden burst of new comments can hit the rolling-window quota, especially during playtest. Triage gracefully degrades to "approve unknown" when the LLM is unavailable; nothing breaks.
- **Embeddings are computed but unused.** Stored in Redis for v2 semantic retrieval when a sub has 30+ rules and we want top-k rule matching before the LLM call.
- **`runAs: USER` is not used.** Pillar 2 sends modmail as the app (which is fine and standard for Devvit mod tools) rather than the moderator.
- **Mobile sh.reddit.com wiki rendering** can lag for newly-enabled-wiki subs; old.reddit.com always works. Pages are written with `listed: true` and `permLevel: 0` (sub default) to maximize visibility.

## Tech

- TypeScript, [Devvit Web 0.13](https://developers.reddit.com/docs/devvit_web), [Hono](https://hono.dev), Vite, Gemini 2.5 Flash via the official `generativelanguage.googleapis.com/v1beta` REST API.

## License

BSD-3-Clause. Built for Reddit's 2026 Mod Tools & Migrated Apps Hackathon.
