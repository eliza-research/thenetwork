import { describe, expect, test } from "vitest";
import { adjustedRandIndex } from "../src/planted.ts";

describe("adjustedRandIndex at the smallest sizes", () => {
  test("one grouped member agrees with its planted circle completely", () => {
    expect(adjustedRandIndex([["a"]], new Map([["a", 0]]))).toBe(1);
    expect(adjustedRandIndex([["a"]], new Map())).toBe(1);
  });

  test("no grouped members still scores zero, and larger agreements are unchanged", () => {
    expect(adjustedRandIndex([], new Map())).toBe(0);
    expect(adjustedRandIndex([["a", "b"]], new Map([["a", 0], ["b", 0]]))).toBe(1);
    expect(adjustedRandIndex([["a"], ["b"]], new Map([["a", 0], ["b", 1]]))).toBe(1);
    expect(adjustedRandIndex([["a", "b"]], new Map([["a", 0], ["b", 1]]))).toBeLessThan(1);
  });
});
