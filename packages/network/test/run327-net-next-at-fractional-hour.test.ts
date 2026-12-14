import { describe, expect, test } from "vitest";
import { nextAt } from "../src/outreach.ts";

describe("net-next-at-fractional-hour", () => {
  test("net-next-at-fractional-hour", () => {
    const start = Date.UTC(2026, 9, 8, 10, 0); expect(nextAt(start, 7.5, () => true, "UTC")).toBe(Date.UTC(2026, 9, 9, 7, 30));
    expect(nextAt(Date.UTC(2026, 9, 8, 10, 0), 12, () => true, "UTC")).toBe(Date.UTC(2026, 9, 8, 12, 0));
  });
});
