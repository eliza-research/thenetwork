import { describe, expect, it } from "vitest";
import { priceFor, usageOf } from "../src/llm.ts";

describe("priceFor", () => {
  it("prices known models, including prefixed and dated ids", () => {
    expect(priceFor("gpt-6-luna")?.input).toBe(0.1);
    expect(priceFor("openai/gpt-6-luna-2026-10-06")?.input).toBe(0.1);
  });

  it("returns undefined for unknown models, including inherited Object member names", () => {
    expect(priceFor("unknown-model")).toBeUndefined();
    expect(priceFor("constructor")).toBeUndefined();
    expect(priceFor("openai/constructor")).toBeUndefined();
    expect(priceFor("constructor-20260101")).toBeUndefined();
    expect(priceFor("__proto__")).toBeUndefined();
  });

  it("reports cost as unknown when the response model is an inherited member name", () => {
    const usage = usageOf({ model: "constructor", usage: { prompt_tokens: 100, completion_tokens: 10 } });
    expect(usage.costKnown).toBe(false);
    expect(usage.costMicro).toBe(0);
  });
});
