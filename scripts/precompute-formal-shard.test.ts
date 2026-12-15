import { describe, expect, test } from "vitest";
import { shardOf } from "./precompute-formal-shard.ts";
import type { Spec } from "../tools/vibestack/vibestack/pipeline.ts";

const specs = (...names: string[]): Spec[] => names.map((name) => ({ name }) as Spec);

describe("formal shard assignment", () => {
  test("zero-weight specs still spread across every shard", () => {
    const all = specs("a", "b", "c", "d");
    expect(shardOf(all, 1, 2, () => 0).map((s) => s.name)).toEqual(["a", "c"]);
    expect(shardOf(all, 2, 2, () => 0).map((s) => s.name)).toEqual(["b", "d"]);
  });

  test("a negative or non-finite weight cannot pull every spec into one shard", () => {
    const all = specs("a", "b", "c");
    const weights: Record<string, number> = { a: -5, b: Number.NaN, c: 0 };
    const shards = [1, 2, 3].map((index) => shardOf(all, index, 3, (s) => weights[s.name]!));
    expect(shards.every((shard) => shard.length === 1)).toBe(true);
  });

  test("heavier specs still land in the least-loaded shard", () => {
    const all = specs("heavy", "light-a", "light-b");
    const weights: Record<string, number> = { heavy: 10, "light-a": 1, "light-b": 1 };
    expect(shardOf(all, 1, 2, (s) => weights[s.name]!).map((s) => s.name)).toEqual(["heavy"]);
    expect(shardOf(all, 2, 2, (s) => weights[s.name]!).map((s) => s.name)).toEqual(["light-a", "light-b"]);
  });
});
