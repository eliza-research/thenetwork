import { describe, expect, test } from "vitest";
import { slopOptions } from "../src/packs/dating/options.ts";
import { slopPairRules } from "../src/packs/dating/rules.ts";

describe("eng-already-introduced-nan-time", () => {
  test("eng-already-introduced-nan-time", () => {
    const rule = slopPairRules(slopOptions()).find(r => r.id === "already_introduced")!;
    const mk = (at: number) => ({ now: 100 * 86400000, edgeHas: () => false, pairInteractions: new Map([["a|b", [{ outcome: "declined", at }]]]) }) as never;
    expect(rule.check(mk(NaN), "a", "b", "Date" as never, undefined as never, undefined as never)).toBe("already_introduced");
    expect(rule.check(mk(0), "a", "b", "Date" as never, undefined as never, undefined as never)).toBeNull();
  });
});
