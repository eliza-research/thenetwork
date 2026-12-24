import { describe, expect, test } from "vitest";
import { priceFor, usageOf } from "../src/llm.ts";

describe("priceFor", () => {
  test("inherited Object.prototype names are not prices", () => {
    for (const model of ["constructor", "__proto__", "openai/constructor", "constructor-20260101"]) {
      expect(priceFor(model)).toBeUndefined();
      const r = usageOf({ model, usage: { prompt_tokens: 1000, completion_tokens: 100 } });
      expect(r.costMicro).toBe(0);
      expect(r.costKnown).toBe(false);
    }
    // A known requested model is used as the fallback price.
    const fb = usageOf({ model: "constructor", usage: { prompt_tokens: 1000, completion_tokens: 100 } }, "gpt-6-luna");
    expect(fb.costMicro).toBe(150);
    expect(fb.costKnown).toBe(true);
    expect(priceFor("gpt-6-luna")?.input).toBe(0.1);
  });
});
