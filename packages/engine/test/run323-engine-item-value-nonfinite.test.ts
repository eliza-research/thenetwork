import { describe, expect, test } from "vitest";
import { itemValue } from "../src/attention.ts";

describe("engine-item-value-nonfinite", () => {
  test("engine-item-value-nonfinite", () => {
    expect(itemValue({ enjoy: NaN, accept: 1, kind: "profiling_question", evi: 1, category: "social", urgency: { expiresAt: 0 } } as never, { categoryWeight: {} })).toBe(0);
    expect(itemValue({ enjoy: 1, accept: NaN, kind: "profiling_question", evi: 1, category: "social", urgency: { expiresAt: 0 } } as never, { categoryWeight: {} })).toBe(0);
    expect(itemValue({ enjoy: 1, accept: 1, kind: "profiling_question", evi: 1, category: "social", urgency: { expiresAt: 0 } } as never, { categoryWeight: {} })).toBeGreaterThan(0);
  });
});
