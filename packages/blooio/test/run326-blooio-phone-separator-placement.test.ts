import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("blooio-phone-separator-placement", () => {
  test("blooio-phone-separator-placement", () => {
    expect(toE164("-5551234567")).toBeNull(); expect(toE164("555--123--4567")).toBeNull(); expect(toE164("555.123.4567-")).toBeNull();
    expect(toE164("555-123-4567")).toBe("+15551234567"); expect(toE164("+1 (555) 123-4567")).toBe("+15551234567"); expect(normalizeAddress("555-123-4567")).toBe("+15551234567");
  });
});
