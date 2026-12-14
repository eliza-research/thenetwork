import { describe, expect, test } from "vitest";
import { intersectCount } from "../src/match/pair.ts";

describe("eng-intersect-count-duplicate-tags", () => {
  test("eng-intersect-count-duplicate-tags", () => {
    expect(intersectCount([1, 1, 2] as never, [1, 1, 3] as never)).toBe(1);
    expect(intersectCount([1, 2, 3] as never, [2, 3, 4] as never)).toBe(2); expect(intersectCount([] as never, [1] as never)).toBe(0);
  });
});
