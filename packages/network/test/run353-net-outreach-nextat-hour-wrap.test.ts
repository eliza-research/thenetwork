import { describe, expect, test } from "vitest";
import { nextAt } from "../src/outreach.ts";

describe("net-outreach-nextat-hour-wrap", () => {
  test("net-outreach-nextat-hour-wrap", () => {
    const t = Date.UTC(2026, 11, 15, 17, 0);
    expect(nextAt(t, 24)).toBe(nextAt(t, 0));
    expect(nextAt(t, 24)).toBeGreaterThan(t);
    expect(nextAt(t, 12)).toBeGreaterThan(t);
  });
});
