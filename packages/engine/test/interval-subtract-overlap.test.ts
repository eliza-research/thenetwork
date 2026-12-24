import { describe, expect, test } from "vitest";
import { subtract, type Interval } from "../src/interval.ts";

describe("interval subtract with an unnormalised base", () => {
  test("an overlapping, unsorted base is cut as the span it covers", () => {
    expect(subtract([[2, 3], [0, 10]], [5, 6])).toEqual([[0, 5], [6, 10]]);
    expect(subtract([[8, 10], [0, 4]], [3, 9])).toEqual([[0, 3], [9, 10]]);
    expect(subtract([[0, 4], [2, 6]], [10, 12])).toEqual([[0, 6]]);
  });
  test("invalid pieces still drop out and ordinary subtract is unchanged", () => {
    expect(subtract([[0, 10], [NaN, 3], [7, 2]] as Interval[], [3, 5])).toEqual([[0, 3], [5, 10]]);
    expect(subtract([[0, 10]], [7, 3])).toEqual([[0, 10]]);
  });
});
