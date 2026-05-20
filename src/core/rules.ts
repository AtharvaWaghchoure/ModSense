import { reddit, redis, settings } from '@devvit/web/server';
import { embed } from './gemini';

export type Rule = {
  id: string;
  title: string;
  body: string;
  fullText: string;
};

const RULES_KEY = (sub: string) => `rules:${sub}:list`;
const EMBED_KEY = (sub: string) => `rules:${sub}:embeddings`;
const CACHE_STAMP = (sub: string) => `rules:${sub}:stamp`;

const FALLBACK_PAGE = 'modsense/rules';

export function parseRules(markdown: string): Rule[] {
  const text = markdown.trim();
  if (!text) return [];

  const h2 = text.split(/\n(?=##\s+)/g).filter((s) => /^##\s+/.test(s.trim()));
  if (h2.length >= 2) return h2.map(blockToRule);

  const h1 = text.split(/\n(?=#\s+)/g).filter((s) => /^#\s+/.test(s.trim()));
  if (h1.length >= 2) return h1.map(blockToRule);

  const numbered = text
    .split(/\n(?=\d+\.\s+)/g)
    .filter((s) => /^\d+\.\s+/.test(s.trim()));
  if (numbered.length >= 2) return numbered.map(blockToRule);

  return [blockToRule(text)];
}

function blockToRule(block: string, idx?: number): Rule {
  const trimmed = block.trim();
  const firstLine = trimmed.split('\n')[0] ?? '';
  const title = firstLine
    .replace(/^#+\s*/, '')
    .replace(/^\d+\.\s*/, '')
    .trim();
  const body = trimmed.split('\n').slice(1).join('\n').trim();
  const slug =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || `rule-${idx ?? 0}`;
  return { id: slug, title, body, fullText: trimmed };
}

export async function loadRulesFromWiki(subName: string): Promise<Rule[]> {
  const pagePath =
    (await settings.get<string>('rules_wiki_page')) || FALLBACK_PAGE;
  try {
    const page = await reddit.getWikiPage(subName, pagePath);
    return parseRules(page.content);
  } catch (err) {
    console.warn(
      `[modsense] could not load wiki page '${pagePath}' for r/${subName}:`,
      err
    );
    return [];
  }
}

export async function refreshRulesCache(subName: string): Promise<Rule[]> {
  const rules = await loadRulesFromWiki(subName);
  if (rules.length === 0) {
    await redis.del(RULES_KEY(subName), EMBED_KEY(subName), CACHE_STAMP(subName));
    return [];
  }

  await redis.set(RULES_KEY(subName), JSON.stringify(rules));

  const embeddings: Record<string, string> = {};
  for (const rule of rules) {
    try {
      const vec = await embed(`${rule.title}\n${rule.body}`);
      embeddings[rule.id] = JSON.stringify(vec);
    } catch (err) {
      console.warn(`[modsense] embed failed for rule ${rule.id}:`, err);
    }
  }
  if (Object.keys(embeddings).length > 0) {
    await redis.hSet(EMBED_KEY(subName), embeddings);
  }
  await redis.set(CACHE_STAMP(subName), String(Date.now()));
  return rules;
}

export async function getCachedRules(subName: string): Promise<Rule[]> {
  const raw = await redis.get(RULES_KEY(subName));
  if (!raw) return refreshRulesCache(subName);
  try {
    return JSON.parse(raw) as Rule[];
  } catch {
    return refreshRulesCache(subName);
  }
}

export async function getRuleEmbeddings(
  subName: string
): Promise<Record<string, number[]>> {
  const raw = await redis.hGetAll(EMBED_KEY(subName));
  const out: Record<string, number[]> = {};
  for (const [id, v] of Object.entries(raw)) {
    try {
      out[id] = JSON.parse(v) as number[];
    } catch {
      // skip malformed
    }
  }
  return out;
}

export function rulesAsContext(rules: Rule[]): string {
  return rules
    .map(
      (r, i) =>
        `[${i + 1}] id=${r.id}\nTitle: ${r.title}\nBody: ${r.body || '(no body)'}`
    )
    .join('\n\n');
}
