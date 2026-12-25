import { describe, expect, test } from "vitest";
import { subtract } from "../src/interval.ts";

describe("subtract overlapping base intervals", () => {
  test("overlapping base intervals do not double-cover the result", () => {
    expect(subtract([[0, 10], [5, 15]], [3, 4])).toEqual([[0, 3], [4, 15]]);
  });
  test("a plain subtraction still works", () => {
    expect(subtract([[0, 10]], [3, 4])).toEqual([[0, 3], [4, 10]]);
  });
});
