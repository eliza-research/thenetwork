import { describe, expect, test } from "vitest";
import { attentionCost, itemValue, kindWeight } from "../src/attention.ts";

const item = (over: Record<string, unknown>) => ({
  kind: "intro_probe", category: "friends", enjoy: 0.5, accept: 1,
  urgency: { expiresAt: Number.MAX_SAFE_INTEGER }, effort: "meet_short", ...over,
}) as never;

describe("attention value/cost finiteness", () => {
  test("non-finite enjoy/evi/category weight stay finite", () => {
    expect(itemValue(item({ enjoy: NaN }), { categoryWeight: {} })).toBe(0);
    expect(itemValue(item({ enjoy: Infinity, accept: 0 }), { categoryWeight: {} })).toBe(0);
    expect(itemValue(item({}), { categoryWeight: { friends: NaN } as never })).toBe(0);
    expect(Number.isFinite(kindWeight({ kind: "profiling_question", evi: NaN }))).toBe(true);
    expect(Number.isFinite(attentionCost([{ effort: "meet_short", enjoy: NaN }]))).toBe(true);
  });
  test("ordinary values are unchanged in shape", () => {
    expect(itemValue(item({}), { categoryWeight: {} })).toBeGreaterThan(0);
    expect(attentionCost([{ effort: "meet_short", enjoy: 1 }])).toBe(1);
  });
});
