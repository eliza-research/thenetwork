import { describe, expect, test } from "vitest";
import { allowedAt } from "../src/outreach.ts";

describe("net-allowed-at-corrupt", () => {
  test("net-allowed-at-corrupt", () => {
    const noon = Date.UTC(2026, 0, 5, 17, 0);
    expect(allowedAt(noon, [22, 7], "Not/AZone")).toBe(false);
    expect(allowedAt(noon, [Number.NaN, 7], "America/New_York")).toBe(false);
    expect(allowedAt(Number.NaN, [22, 7], "America/New_York")).toBe(false);
    expect(allowedAt(noon, [22, 7], "America/New_York")).toBe(true);
    expect(allowedAt(noon, null as never, "America/New_York")).toBe(false);
    expect(allowedAt(noon, undefined as never, "America/New_York")).toBe(false);
  });
});
