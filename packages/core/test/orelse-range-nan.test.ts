import { describe, expect, test } from "vitest";
import { hasOrElseThreat } from "../src/abuse.ts";

describe("hasOrElseThreat scan range", () => {
  const text = "Answer me or else.";
  test("a non-finite or reversed range matches nothing", () => {
    expect(hasOrElseThreat(text, { start: Number.NaN, end: 10 })).toBe(false);
    expect(hasOrElseThreat(text, { start: 0, end: Number.NaN })).toBe(false);
    expect(hasOrElseThreat(text, { start: 0, end: Number.POSITIVE_INFINITY })).toBe(false);
    expect(hasOrElseThreat(text, { start: 10, end: 2 })).toBe(false);
  });
  test("an ordinary range still scopes the scan", () => {
    expect(hasOrElseThreat(text)).toBe(true);
    expect(hasOrElseThreat(text, { start: 0, end: text.length })).toBe(true);
    expect(hasOrElseThreat(text, { start: 0, end: 5 })).toBe(false);
  });
});
