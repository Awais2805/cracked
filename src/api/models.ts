import type { Effort, ModelInfo, Usage } from '../types.js';

/**
 * Model catalogue for the abliteration.ai provider.
 *
 * Provider findings (verified with live calls, 2026-12-11):
 * - `thinking: {type: 'enabled', budget_tokens: N}` is ACCEPTED on /v1/messages. The provider
 *   enforces `budget_tokens < max_tokens` and answers 400 "thinking.budget_tokens must be less
 *   than max_tokens." otherwise, so the client clamps the budget (see thinkingBudget()).
 * - The models emit `thinking` blocks even without the parameter, so effort mostly bounds how
 *   much the model may think.
 * - Thinking signatures are NOT validated: history with a bogus or missing signature is accepted.
 *   We still echo them verbatim to stay protocol-correct.
 * - GET /v1/models reports context_length and pricing per model. The figures below match it.
 */
export const MODELS: ModelInfo[] = [
  { id: 'abliterated-model', alias: 'v1', label: 'Abliterated v1', contextWindow: 262144, defaultEffort: 'high' },
  { id: 'abliterated-model-large', alias: 'large', label: 'Abliterated Large', contextWindow: 1000000, defaultEffort: 'high' },
  { id: 'abliterated-model-large-v2', alias: 'v2', label: 'Abliterated Large v2', contextWindow: 1000000, defaultEffort: 'high' },
  { id: 'abliterated-model-large-flash', alias: 'flash', label: 'Abliterated Large Flash', contextWindow: 1048576, defaultEffort: 'medium' },
];

export const DEFAULT_MODEL = 'abliterated-model-large-v2';
export const SMALL_MODEL = 'abliterated-model-large-flash';
export const DEFAULT_CONTEXT_WINDOW = 200000;

/** Thinking budget (tokens) per effort level. Clamped below max_tokens by thinkingBudget(). */
export const EFFORT_BUDGET: Record<Effort, number> = {
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 31744,
};

export const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Smallest budget worth sending; below this the thinking parameter is omitted. */
const MIN_THINKING_BUDGET = 1024;

/**
 * Budget to send for a request, or undefined to omit the `thinking` parameter.
 * Keeps at least 1024 tokens (or a quarter of max_tokens) for the visible answer.
 */
export function thinkingBudget(effort: Effort | undefined, maxTokens: number): number | undefined {
  if (!effort) return undefined;
  const want = EFFORT_BUDGET[effort];
  if (!want) return undefined;
  const reserve = Math.max(1024, Math.floor(maxTokens / 4));
  const budget = Math.min(want, maxTokens - reserve);
  return budget >= MIN_THINKING_BUDGET ? budget : undefined;
}

interface Pricing { input: number; output: number; cacheRead: number; cacheWrite: number }

/** USD per token, from GET /v1/models. Unknown models use the abliterated-model rates. */
const DEFAULT_PRICING: Pricing = { input: 1e-6, output: 3e-6, cacheRead: 1e-7, cacheWrite: 1e-6 };
const PRICING: Record<string, Pricing> = {
  'abliterated-model': DEFAULT_PRICING,
  'abliterated-model-large': { input: 3e-6, output: 5e-6, cacheRead: 3e-7, cacheWrite: 3e-6 },
  'abliterated-model-large-v2': { input: 3e-6, output: 5e-6, cacheRead: 3e-7, cacheWrite: 3e-6 },
  'abliterated-model-large-flash': { input: 1e-6, output: 2e-6, cacheRead: 1e-7, cacheWrite: 1e-6 },
};

/** Map an alias (v1/large/v2/flash, case-insensitive) or id to a provider id. Unknown strings pass through. */
export function resolveModel(aliasOrId: string): string {
  const key = typeof aliasOrId === 'string' ? aliasOrId.trim() : '';
  if (!key) return DEFAULT_MODEL;
  const lower = key.toLowerCase();
  if (lower === 'default') return DEFAULT_MODEL;
  if (lower === 'small' || lower === 'fast') return SMALL_MODEL;
  const hit = MODELS.find((m) => m.alias?.toLowerCase() === lower || m.id.toLowerCase() === lower);
  return hit ? hit.id : key;
}

export function modelInfo(id: string): ModelInfo {
  const resolved = resolveModel(id);
  const hit = MODELS.find((m) => m.id === resolved);
  if (hit) return hit;
  return { id: resolved, label: resolved, contextWindow: DEFAULT_CONTEXT_WINDOW, defaultEffort: 'high' };
}

export function costUsd(model: string, u: Usage): number {
  const id = resolveModel(model);
  const p = Object.hasOwn(PRICING, id) ? PRICING[id] : DEFAULT_PRICING;
  const n = (x: number | undefined) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
  return (
    n(u.input_tokens) * p.input +
    n(u.output_tokens) * p.output +
    n(u.cache_read_input_tokens) * p.cacheRead +
    n(u.cache_creation_input_tokens) * p.cacheWrite
  );
}
