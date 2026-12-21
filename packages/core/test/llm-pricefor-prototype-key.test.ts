import { describe, expect, test } from "vitest";
import { priceFor, usageOf } from "../src/llm.ts";

describe("priceFor prototype keys", () => {
  test("inherited Object keys are not prices", () => {
    for (const model of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(priceFor(model)).toBeUndefined();
    }
    expect(priceFor("gpt-6-luna")).toBeDefined();
  });

  test("prototype model id does not fake costKnown or block requested fallback", () => {
    const data = { model: "constructor", usage: { prompt_tokens: 1000, completion_tokens: 1000 } };
    const unknown = usageOf(data);
    expect(unknown.costKnown).toBe(false);
    expect(unknown.costMicro).toBe(0);
    const fallback = usageOf(data, "gpt-6-luna");
    expect(fallback.costKnown).toBe(true);
    expect(fallback.costMicro).toBeGreaterThan(0);
  });
});
