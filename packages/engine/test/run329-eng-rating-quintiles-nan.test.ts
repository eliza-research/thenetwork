import { describe, expect, test } from "vitest";
import { ratingQuintiles } from "../src/packs/dating/biasMonitor.ts";

describe("eng-rating-quintiles-nan", () => {
  test("eng-rating-quintiles-nan", () => {
    const q = ratingQuintiles(new Map([["a", Number.NaN], ["b", 1], ["c", 2]])); expect(q.has("a")).toBe(false); expect(q.size).toBe(2);
    const q2 = ratingQuintiles(new Map([["a", 1], ["b", 2]])); expect(q2.size).toBe(2);
  });
});
