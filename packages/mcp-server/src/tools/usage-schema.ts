import * as z from "zod/v4";

/**
 * Strict zod mirror of core's SessionUsageCompact: the object `session_usage_report` returns as `usage` and
 * `session_end` accepts as `usage`. Numbers are bounded and model names are charset-restricted because this
 * object ends up in a journal; core's renderUsageSection sanitizes again.
 */
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const rateValue = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);
const share = z.number().min(0).max(1);
const MODEL = /^[A-Za-z0-9._\-[\]?]+$/;
const model = z.string().min(1).max(80).regex(MODEL);

const tokens = {
  requests: count,
  input: count,
  cache_write: count,
  cache_read: count,
  output: count,
  total: count,
};
const stat = z.strictObject({ peak: rateValue, average: rateValue });
const rateBlock = z.strictObject({
  requests_per_min: stat,
  input_tokens_per_min: stat,
  cache_read_tokens_per_min: stat,
  output_tokens_per_min: stat,
});

export const usageCompactSchema = z.strictObject({
  truncated: z.boolean().optional(),
  session_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i).optional(),
  totals: z.strictObject(tokens),
  by_model: z.array(z.strictObject({ model, ...tokens })).max(50),
  by_role_model: z.array(z.strictObject({ role: z.enum(["orchestrator", "sub-agent"]), model, ...tokens })).max(50),
  cache: z.strictObject({ prompt_tokens: count, cache_read_share: share, cache_write_share: share, uncached_share: share }),
  rates: z
    .strictObject({
      window_minutes: rateValue,
      active_minutes: count,
      overall: rateBlock,
      per_model_peaks: z
        .array(z.strictObject({ model, requests_per_min: rateValue, input_tokens_per_min: rateValue, output_tokens_per_min: rateValue }))
        .max(50),
    })
    .optional(),
});
