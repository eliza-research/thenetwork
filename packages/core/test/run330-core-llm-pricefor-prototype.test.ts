import { describe, expect, test } from "vitest";
import { priceFor, usageOf } from "../src/llm.ts";

describe("core-llm-pricefor-prototype", () => {
  test("core-llm-pricefor-prototype", () => {
    expect(priceFor("toString")).toBeUndefined(); expect(priceFor("constructor")).toBeUndefined(); const u = usageOf({ model: "toString", usage: { prompt_tokens: 1000, completion_tokens: 1000 } }); expect(u.costKnown).toBe(false); expect(u.costMicro).toBe(0);
    expect(priceFor("openai/gpt-6-luna-20260101")?.input).toBe(0.1); expect(priceFor("unknown-model")).toBeUndefined();
  });
});
