import { describe, expect, it } from "vitest";
import { fromLocal } from "../src/time.ts";

describe("fromLocal in a spring-forward gap", () => {
  it("lands on the first instant after a half-hour gap (Lord Howe)", () => {
    // 2026-10-04 02:00 -> 02:30 in Australia/Lord_Howe, so 02:15 does not
    // exist; the first instant after the gap is 02:30 local = 15:30 UTC.
    expect(fromLocal(2026, 10, 4, 2.25, "Australia/Lord_Howe")).toBe(Date.UTC(2026, 9, 3, 15, 30));
  });

  it("lands on the first instant after the gap in a :45-offset zone (Chatham)", () => {
    // 2026-09-27 02:45 -> 03:45 in Pacific/Chatham, so 03:00 does not exist;
    // the first instant after the gap is 03:45 local = 14:00 UTC.
    expect(fromLocal(2026, 9, 27, 3, "Pacific/Chatham")).toBe(Date.UTC(2026, 8, 26, 14, 0));
  });

  it("still lands on the first instant after a whole-hour gap (New York)", () => {
    expect(fromLocal(2026, 3, 8, 2.5, "America/New_York")).toBe(Date.UTC(2026, 2, 8, 7, 0));
  });

  it("resolves an ordinary wall-clock time unchanged", () => {
    expect(fromLocal(2026, 6, 15, 9, "America/New_York")).toBe(Date.UTC(2026, 5, 15, 13, 0));
  });
});
