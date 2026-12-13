import { describe, expect, test } from "vitest";
import { toE164 } from "../src/phone.ts";
describe("toE164 NANP area code", () => {
  test("0 and 1 area codes are rejected, real ones pass", () => {
    expect(toE164("0123456789")).toBeNull();
    expect(toE164("1234567890")).toBeNull();
    expect(toE164("1-123-456-7890")).toBeNull();
    expect(toE164("212-555-0101")).toBe("+12125550101");
  });
});
