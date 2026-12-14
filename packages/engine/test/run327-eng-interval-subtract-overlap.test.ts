import { describe, expect, test } from "vitest";
import { subtract } from "../src/interval.ts";

describe("eng-interval-subtract-overlap", () => {
  test("eng-interval-subtract-overlap", () => {
    expect(subtract([[0, 10], [5, 15]], [20, 20])).toEqual([[0, 15]]); expect(subtract([[0, 10], [5, 15]], [7, 8])).toEqual([[0, 7], [8, 15]]);
    expect(subtract([[0, 10]], [3, 5])).toEqual([[0, 3], [5, 10]]);
  });
});
