import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-netherlands", () => {
  test("bloo-phone-trunk-zero-netherlands", () => {
    expect(toE164("+31 (0) 20 123 4567")).toBe("+31201234567");
    expect(normalizeAddress("+41 (0) 44 668 1800")).toBe("+41446681800");
    expect(toE164("+442079460958")).toBe("+442079460958");
  });
});
