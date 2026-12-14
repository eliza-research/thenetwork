import { describe, expect, test } from "vitest";
import { usageOf } from "../src/llm.ts";

describe("core-llm-usage-negative-tokens", () => {
  test("core-llm-usage-negative-tokens", () => {
    const u = usageOf({ model: "gpt-6-luna", usage: { prompt_tokens: -1000000, completion_tokens: -1000000, prompt_tokens_details: { cached_tokens: -5 } } }); expect(u.costMicro).toBe(0); expect(u.usage.promptTokens).toBe(0); expect(u.usage.completionTokens).toBe(0);
    const ok = usageOf({ model: "gpt-6-luna", usage: { prompt_tokens: 1000000, completion_tokens: 1000000 } }); expect(ok.costMicro).toBe(600000); expect(ok.usage.promptTokens).toBe(1000000);
  });
});
