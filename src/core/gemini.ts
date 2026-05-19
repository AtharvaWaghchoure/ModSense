import { settings } from '@devvit/web/server';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const GEN_MODEL = 'gemini-2.5-flash';
const EMBED_MODEL = 'gemini-embedding-001';

export type JsonSchema = Record<string, unknown>;

export type GenerateOptions = {
  systemInstruction?: string;
  schema?: JsonSchema;
  temperature?: number;
  maxOutputTokens?: number;
};

async function getApiKey(): Promise<string> {
  const key = await settings.get<string>('gemini_api_key');
  if (!key) {
    throw new Error(
      'gemini_api_key is not set for this subreddit. Mods: open ModSense settings and paste a free key from https://aistudio.google.com.'
    );
  }
  return key;
}

export async function generate<T = unknown>(
  userPrompt: string,
  opts: GenerateOptions = {}
): Promise<T> {
  const apiKey = await getApiKey();
  const url = `${BASE}/models/${GEN_MODEL}:generateContent?key=${apiKey}`;

  const body: Record<string, unknown> = {
    contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    generationConfig: {
      temperature: opts.temperature ?? 0.2,
      maxOutputTokens: opts.maxOutputTokens ?? 2048,
      thinkingConfig: { thinkingBudget: 0 },
      ...(opts.schema
        ? { responseMimeType: 'application/json', responseSchema: opts.schema }
        : {}),
    },
  };
  if (opts.systemInstruction) {
    body.systemInstruction = { parts: [{ text: opts.systemInstruction }] };
  }

  const res = await fetchWithRetry(url, body, 'generate');
  const json = (await res.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string }> };
      finishReason?: string;
    }>;
  };
  const candidate = json.candidates?.[0];
  const text = candidate?.content?.parts?.[0]?.text ?? '';
  if (!text) {
    throw new Error(
      `Gemini returned empty response (finishReason=${candidate?.finishReason ?? 'unknown'})`
    );
  }

  if (opts.schema) {
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(
        `Gemini returned non-JSON (finishReason=${candidate?.finishReason ?? 'unknown'}): ${text.slice(0, 400)}`
      );
    }
  }
  return text as unknown as T;
}

export async function embed(text: string): Promise<number[]> {
  const apiKey = await getApiKey();
  const url = `${BASE}/models/${EMBED_MODEL}:embedContent?key=${apiKey}`;
  const body = { content: { parts: [{ text }] } };

  const res = await fetchWithRetry(url, body, 'embed');
  const json = (await res.json()) as {
    embedding?: { values?: number[] };
  };
  const values = json.embedding?.values;
  if (!values?.length) throw new Error('Gemini embed returned no values');
  return values;
}

async function fetchWithRetry(
  url: string,
  body: unknown,
  label: string
): Promise<Response> {
  const delays = [0, 750, 2500];
  let lastErr: unknown;
  for (let i = 0; i < delays.length; i++) {
    if (delays[i] && delays[i]! > 0) {
      await new Promise((r) => setTimeout(r, delays[i]));
    }
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.ok) return res;
      const transient =
        res.status === 429 || res.status === 503 || res.status === 504;
      const errText = await res.text().catch(() => '');
      lastErr = new Error(
        `Gemini ${label} ${res.status}: ${errText.slice(0, 400)}`
      );
      if (!transient) throw lastErr;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr ?? new Error(`Gemini ${label}: unknown error`);
}

export function cosineSim(a: number[], b: number[]): number {
  let dot = 0;
  let magA = 0;
  let magB = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const ai = a[i]!;
    const bi = b[i]!;
    dot += ai * bi;
    magA += ai * ai;
    magB += bi * bi;
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom === 0 ? 0 : dot / denom;
}
