import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-ghana-senegal", () => {
  test("bloo-phone-trunk-zero-ghana-senegal", () => {
    expect(toE164("+233 (0) 30 255 0101")).toBe("+233302550101");
    expect(toE164("+221 (0) 33 555 0101")).toBe("+221335550101");
    expect(normalizeAddress("+233 (0) 30 255 0101")).toBe("+233302550101");
  });
});
