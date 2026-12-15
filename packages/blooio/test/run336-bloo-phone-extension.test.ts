import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-extension", () => {
  test("bloo-phone-extension", () => {
    expect(toE164("+1 (555) 123-4567 ext 9")).toBe("+15551234567");
    expect(normalizeAddress("555-123-4567 x42")).toBe("+15551234567"); expect(toE164("+15551234567")).toBe("+15551234567"); expect(toE164("+1 555 123 4567 ext: 9")).toBe("+15551234567"); expect(toE164("+1 555 123 4567 ext #9")).toBe("+15551234567");
  });
});
