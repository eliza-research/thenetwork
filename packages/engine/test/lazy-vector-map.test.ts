import { describe, expect, test } from "vitest";
import { LazyVectorMap } from "../src/world.ts";

describe("LazyVectorMap Map contract", () => {
  test("size, keys and iteration include not-yet-materialized entries", () => {
    const m = new LazyVectorMap();
    m.registerLazy("a", () => [1]);
    m.set("b", [2]);
    expect(m.size).toBe(2);
    expect([...m.keys()].sort()).toEqual(["a", "b"]);
    expect([...m.entries()].sort()).toEqual([["a", [1]], ["b", [2]]]);
    expect([...m.values()].sort()).toEqual([[1], [2]]);
    const seen: string[] = [];
    m.forEach((_v, k) => seen.push(k));
    expect(seen.sort()).toEqual(["a", "b"]);
  });

  test("delete and clear remove lazy entries instead of resurrecting them", () => {
    const m = new LazyVectorMap();
    m.registerLazy("a", () => [1]);
    expect(m.delete("a")).toBe(true);
    expect(m.has("a")).toBe(false);
    expect(m.get("a")).toBeUndefined();
    m.registerLazy("b", () => [2]);
    m.clear();
    expect(m.size).toBe(0);
    expect(m.get("b")).toBeUndefined();
  });

  test("set replaces a lazy source and re-registering replaces a value", () => {
    const m = new LazyVectorMap();
    m.registerLazy("a", () => [1]);
    m.set("a", [9]);
    expect(m.get("a")).toEqual([9]);
    m.delete("a");
    expect(m.get("a")).toBeUndefined();
    m.set("b", [2]);
    m.registerLazy("b", () => [3]);
    expect(m.get("b")).toEqual([3]);
    expect(m.size).toBe(1);
  });
});
