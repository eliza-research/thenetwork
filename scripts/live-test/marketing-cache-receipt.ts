import * as Schema from "effect/Schema";

export const MARKETING_CACHE_REQUESTS = 2;
export const MARKETING_CACHE_BUDGET_USD = 0.01;

const providerAttempt = Schema.Struct({
  requestHash: Schema.String,
  status: Schema.Number,
  model: Schema.String,
  promptTokens: Schema.Number,
  cachedPromptTokens: Schema.Number,
  completionTokens: Schema.Number,
  reasoningTokens: Schema.Number,
  costMicros: Schema.Number,
  providerReportedCost: Schema.Boolean,
  latencyMs: Schema.Number,
});

export const readMarketingCacheAttempts = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(providerAttempt)));
export type MarketingCacheAttempt = ReturnType<typeof readMarketingCacheAttempts>[number];
