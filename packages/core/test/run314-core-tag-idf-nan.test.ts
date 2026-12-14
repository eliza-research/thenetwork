import { describe, expect, test } from "vitest";
import { tagIdfPm } from "../src/tags/affinity.ts";

describe("core-tag-idf-nan", () => {
  test("core-tag-idf-nan", () => {
    expect(tagIdfPm(Number.NaN, 100)).toBeGreaterThanOrEqual(200);
    expect(tagIdfPm(0, Number.NaN)).toBe(500);
    expect(tagIdfPm(5, 100)).toBeGreaterThanOrEqual(200);
  });
});
