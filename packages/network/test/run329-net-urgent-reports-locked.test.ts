import { describe, expect, test } from "vitest";
import { URGENT_REPORTS } from "../src/reports.ts";

describe("net-urgent-reports-locked", () => {
  test("net-urgent-reports-locked", () => {
    expect(() => (URGENT_REPORTS as Set<string>).delete("minor")).toThrow(); expect(() => Set.prototype.add.call(URGENT_REPORTS, "other")).toThrow(); expect(() => Set.prototype.delete.call(URGENT_REPORTS, "minor")).toThrow(); expect(URGENT_REPORTS.has("minor")).toBe(true); expect(URGENT_REPORTS.size).toBe(5); expect([...URGENT_REPORTS].sort()).toEqual(["harassment", "minor", "older_than_stated", "scam", "unsafe"]);
    expect(URGENT_REPORTS.has("harassment")).toBe(true); expect(URGENT_REPORTS.has("other" as never)).toBe(false);
  });
});
