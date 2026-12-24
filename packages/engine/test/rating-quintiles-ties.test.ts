import { describe, expect, test } from "vitest";
import { ratingQuintiles } from "../src/packs/love/biasMonitor.ts";

describe("ratingQuintiles", () => {
  test("equal ratings share a quintile instead of splitting by member id", () => {
    const quintiles = ratingQuintiles(new Map([
      ["z-member", 0.5],
      ["a-member", 0.5],
      ["m-member", 0.5],
    ]));
    expect([...quintiles.values()]).toEqual(["q1", "q1", "q1"]);
  });

  test("a tie crossing a quintile boundary stays in the first tied quintile", () => {
    const quintiles = ratingQuintiles(new Map([
      ["a", 0], ["b", 0], ["c", 0], ["d", 1], ["e", 2],
      ["f", 3], ["g", 4], ["h", 5], ["i", 6], ["j", 7],
    ]));
    expect([...quintiles.entries()]).toEqual([
      ["a", "q1"], ["b", "q1"], ["c", "q1"], ["d", "q2"], ["e", "q3"],
      ["f", "q3"], ["g", "q4"], ["h", "q4"], ["i", "q5"], ["j", "q5"],
    ]);
  });

  test("distinct ratings still spread across quintiles", () => {
    const quintiles = ratingQuintiles(new Map(
      Array.from({ length: 10 }, (_, i) => [`m${i}`, i] as const),
    ));
    expect([...quintiles.values()]).toEqual([
      "q1", "q1", "q2", "q2", "q3", "q3", "q4", "q4", "q5", "q5",
    ]);
  });
});
