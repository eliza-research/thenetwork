import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-macedonia-montenegro", () => {
  test("bloo-phone-trunk-zero-macedonia-montenegro", () => {
    expect(toE164("+389 (0) 2 555 0101")).toBe("+38925550101");
    expect(toE164("+382 (0) 20 555 101")).toBe("+38220555101");
    expect(normalizeAddress("+389 (0) 2 555 0101")).toBe("+38925550101");
  });
});
