import { describe, expect, test } from "vitest";
import { attentionCost, itemValue, kindWeight } from "../src/attention.ts";
const item = (over: Record<string, unknown> = {}) => ({
  kind: "profiling_question", category: "friendship", enjoy: 0.8, accept: 0.5, evi: 0.2,
  urgency: { expiresAt: Number.MAX_SAFE_INTEGER }, effort: "meet_short", ...over,
}) as never;
describe("attention item value finiteness", () => {
  test("non-finite evi, enjoy, accept and category weight stay finite", () => {
    expect(Number.isFinite(kindWeight(item({ evi: NaN })))).toBe(true);
    expect(itemValue(item({ enjoy: NaN }), { categoryWeight: {} })).toBe(0);
    expect(itemValue(item({ accept: NaN }), { categoryWeight: {} })).toBe(0);
    expect(Number.isFinite(itemValue(item(), { categoryWeight: { friendship: NaN } } as never))).toBe(true);
    expect(itemValue(item(), { categoryWeight: { friendship: -2 } } as never)).toBe(0);
    expect(Number.isFinite(attentionCost([item({ enjoy: NaN })]))).toBe(true);
  });
});
