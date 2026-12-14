import { describe, expect, test } from "vitest";
import { numbersOf } from "../src/photo-relay.ts";

describe("plat-photo-numbersof-huge-count", () => {
  test("plat-photo-numbersof-huge-count", () => {
    expect(numbersOf(-1, 100000).length).toBe(31); expect(numbersOf(5, Number.NaN)).toEqual([]);
    expect(numbersOf(5, 3)).toEqual([1, 3]);
  });
});
