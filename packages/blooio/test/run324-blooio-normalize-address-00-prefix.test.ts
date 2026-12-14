import { describe, expect, test } from "vitest";
import { normalizeAddress } from "../src/phone.ts";

describe("blooio-normalize-address-00-prefix", () => {
  test("blooio-normalize-address-00-prefix", () => {
    expect(normalizeAddress("0012345")).toBe(normalizeAddress("+12345")); expect(normalizeAddress("0012345")).toBe(normalizeAddress("12345"));
    expect(normalizeAddress("+1 (555) 123-4567")).toBe("+15551234567"); expect(normalizeAddress("chat:abc")).toBe("chat:abc");
  });
});
