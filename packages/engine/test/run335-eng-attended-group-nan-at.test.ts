import { describe, expect, test } from "vitest";
import { attendedGroup } from "../src/packs/friendship/rules.ts";

describe("eng-attended-group-nan-at", () => {
  test("eng-attended-group-nan-at", () => {
    const w = (at: number) => ({ interactions: [{ id: "i1", outcome: "completed", participants: ["a", "b", "c"], at }], now: 1000 }) as never;
    expect(attendedGroup(w(NaN), "a")).toBe(false); expect(attendedGroup(w(2000), "a")).toBe(false); expect(attendedGroup(w(500), "a")).toBe(true);
  });
});
