import { describe, expect, test } from "vitest";
import { priceFor, usageOf } from "../src/llm.ts";

describe("priceFor", () => {
  test("a model named like an Object.prototype member has no price", () => {
    expect(priceFor("constructor")).toBeUndefined();
    expect(priceFor("__proto__")).toBeUndefined();
    expect(priceFor("gpt-6-luna")).toBeDefined();
  });
  test("usageOf falls back to the requested model's price", () => {
    const got = usageOf(
      { model: "constructor", usage: { prompt_tokens: 1000, completion_tokens: 100 } },
      "gpt-6-luna",
    );
    expect(got.costMicro).toBe(150);
    expect(got.costKnown).toBe(true);
    const unknown = usageOf({ model: "constructor", usage: { prompt_tokens: 5, completion_tokens: 5 } });
    expect(unknown.costKnown).toBe(false);
  });
});
