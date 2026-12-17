import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-bosnia-montenegro", () => {
  test("bloo-phone-trunk-zero-bosnia-montenegro", () => {
    expect(toE164("+387 (0) 33 555 0101")).toBe("+387335550101");
    expect(toE164("+382 (0) 20 555 0101")).toBe("+382205550101");
    expect(normalizeAddress("+387 (0) 33 555 0101")).toBe("+387335550101");
  });
});
