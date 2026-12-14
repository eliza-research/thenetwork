import { describe, expect, test } from "vitest";
import { computeAdamicAdar } from "../src/leiden.ts";

const graph = (w: number) => new Map([
  ["a", new Map([["x", w], ["y", 1]])],
  ["x", new Map([["a", 1], ["b", 1]])],
  ["y", new Map([["a", 1], ["b", 1], ["c", 1]])],
  ["b", new Map([["x", 1], ["y", 1]])],
  ["c", new Map([["y", 1]])],
]) as never;
const empty = new Set() as never;

describe("shared-neighbour scores", () => {
  test("an unreadable tie weight does not make the score unreadable", () => {
    const out = computeAdamicAdar(["a"] as never, graph(Number.NaN), empty, empty, empty, empty);
    const score = out.get("a" as never)?.get("b" as never);
    expect(score).toBeDefined();
    expect(Number.isFinite(score)).toBe(true);
    expect(score).toBeGreaterThan(0);
  });
  test("readable tie weights still score through both neighbours", () => {
    const readable = computeAdamicAdar(["a"] as never, graph(1), empty, empty, empty, empty).get("a" as never)?.get("b" as never) ?? 0;
    const unreadable = computeAdamicAdar(["a"] as never, graph(Number.NaN), empty, empty, empty, empty).get("a" as never)?.get("b" as never) ?? 0;
    expect(readable).toBeGreaterThan(unreadable);
  });
});
