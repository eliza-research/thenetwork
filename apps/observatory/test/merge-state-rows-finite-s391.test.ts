import { describe, expect, test } from "vitest";
import { mergeStateRows } from "../src/sources/real.ts";

describe("merged state rows", () => {
  test("a non-finite numeric row adds nothing instead of poisoning the total", () => {
    expect(mergeStateRows([{ n: 3 }, { n: Number.NaN }, { n: 4 }])).toEqual({ n: 7 });
    expect(mergeStateRows([{ n: 3 }, { n: Number.POSITIVE_INFINITY }])).toEqual({ n: 3 });
  });
  test("a non-finite count inside a summed object adds nothing", () => {
    expect(mergeStateRows([{ by: { a: 1, b: 2 } }, { by: { a: Number.NaN, b: 3 } }])).toEqual({ by: { a: 1, b: 5 } });
  });
  test("real rows still sum as before", () => {
    expect(mergeStateRows([{ n: 3 }, { n: null }, { n: 4 }])).toEqual({ n: 7 });
  });
});
