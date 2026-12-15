import { describe, expect, test } from "vitest";
import { utcIsoString } from "../src/age-authority.ts";

describe("corp-utc-fractional-negative", () => {
  test("corp-utc-fractional-negative", () => {
    expect(utcIsoString(-0.5)).toBe("1969-12-31T23:59:59.999Z");
    expect(utcIsoString(0)).toBe("1970-01-01T00:00:00.000Z");
    expect(utcIsoString(1500.9)).toBe("1970-01-01T00:00:01.500Z");
  });
});
