import { describe, expect, test } from "vitest";
import { tagIdfPm } from "../src/tags/affinity.ts";

describe("tagIdfPm with non-finite inputs", () => {
  test("a NaN document frequency does not poison the weight", () => {
    expect(tagIdfPm(NaN, 100)).toBe(tagIdfPm(0, 100));
    expect(Number.isFinite(tagIdfPm(NaN, 100))).toBe(true);
  });
  test("a NaN population reads as the static prior", () => {
    expect(tagIdfPm(1, NaN)).toBe(500);
    expect(tagIdfPm(1, Infinity, 700)).toBe(700);
  });
  test("a NaN prior falls back to the default prior", () => {
    expect(tagIdfPm(1, 10, NaN)).toBe(500);
  });
  test("ordinary inputs are unchanged", () => {
    expect(tagIdfPm(1, 10)).toBe(500);
    expect(tagIdfPm(1, 100)).toBeGreaterThanOrEqual(200);
    expect(tagIdfPm(1, 100)).toBeLessThanOrEqual(1000);
  });
});
