import { describe, expect, test } from "vitest";
import { allowedAt, localDateParts, NY } from "../src/outreach.ts";

describe("net-outreach-invalid-timezone", () => {
  test("net-outreach-invalid-timezone", () => {
    const t = Date.UTC(2026, 0, 5, 17);
    expect(localDateParts(t, "Not/AZone")).toEqual(localDateParts(t, NY));
    expect(allowedAt(t, [22, 8], "Not/AZone")).toBe(allowedAt(t, [22, 8], NY));
  });
});
