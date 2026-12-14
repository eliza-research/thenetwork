import { describe, expect, test } from "vitest";
import { hasOrElseThreat } from "../src/abuse.ts";

describe("core-abuse-range-invalid", () => {
  test("core-abuse-range-invalid", () => {
    expect(hasOrElseThreat("Answer me or else.")).toBe(true);
    expect(hasOrElseThreat("Answer me or else.", { start: Number.NaN, end: Number.NaN })).toBe(false);
    expect(hasOrElseThreat("Answer me or else.", { start: 0, end: 5 })).toBe(false);
    expect(hasOrElseThreat("Answer me or else.", { start: 0, end: 18 })).toBe(true);
  });
});
