import { describe, expect, test } from "vitest";
import { URGENT_REPORTS } from "../src/reports.ts";

describe("net-urgent-reports-locked", () => {
  test("net-urgent-reports-locked", () => {
    expect(() => (URGENT_REPORTS as Set<string>).delete("minor")).toThrow(); expect(URGENT_REPORTS.has("minor")).toBe(true);
    expect(URGENT_REPORTS.has("harassment")).toBe(true); expect(URGENT_REPORTS.has("other" as never)).toBe(false);
  });
});
