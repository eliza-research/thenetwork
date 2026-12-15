import { describe, expect, test } from "vitest";
import { leastMiseryUtility } from "../src/group.ts";

describe("eng-least-misery-no-pairs", () => {
  test("eng-least-misery-no-pairs", () => {
    expect(leastMiseryUtility(0.8, [])).toBe(0.8);
    expect(leastMiseryUtility(0.8, [1])).toBe(0.8);
    expect(leastMiseryUtility(0.8, [0])).toBe(0.4);
  });
});
