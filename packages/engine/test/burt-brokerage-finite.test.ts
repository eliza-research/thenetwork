import { describe, expect, test } from "vitest";
import { computeBurtBrokerage } from "../src/leiden.ts";

const graph = (w: number) => new Map([
  ["a", new Map([["b", w], ["c", 1]])],
  ["b", new Map([["a", 1], ["d", 1]])],
  ["c", new Map([["a", 1], ["d", 1]])],
  ["d", new Map([["b", 1], ["c", 1]])],
]) as never;

describe("brokerage weights", () => {
  test("an unreadable tie weight does not make brokerage unreadable", () => {
    const out = computeBurtBrokerage(["a", "b", "c", "d"] as never, graph(Number.NaN), new Set());
    for (const v of out.values()) expect(Number.isFinite(v)).toBe(true);
    expect(out.get("a" as never)).toBe(0);
  });
  test("readable tie weights still score", () => {
    const out = computeBurtBrokerage(["a", "b", "c", "d"] as never, graph(1), new Set());
    expect(out.get("a" as never)).toBeGreaterThan(0);
  });
});
