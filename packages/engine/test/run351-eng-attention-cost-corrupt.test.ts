import { describe, expect, test } from "vitest";
import { attentionCost } from "../src/attention.ts";

describe("eng-attention-cost-corrupt", () => {
  test("eng-attention-cost-corrupt", () => {
    expect(Number.isFinite(attentionCost([{ effort: "low", enjoy: Number.NaN }] as never))).toBe(true);
    expect(attentionCost([])).toBe(1);
    expect(attentionCost([{ effort: "low", enjoy: 1 }] as never)).toBe(1);
  });
});
