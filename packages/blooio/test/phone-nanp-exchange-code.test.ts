import { describe, expect, test } from "vitest";
import { toE164 } from "../src/phone.ts";
describe("toE164 NANP exchange code", () => {
  test("0 and 1 exchange codes are rejected, real ones pass", () => {
    expect(toE164("212-055-0101")).toBeNull();
    expect(toE164("212-155-0101")).toBeNull();
    expect(toE164("+1 212-155-0101")).toBeNull();
    expect(toE164("1-212-055-0101")).toBeNull();
    expect(toE164("212-555-0101")).toBe("+12125550101");
    expect(toE164("212-255-0101")).toBe("+12122550101");
    expect(toE164("+44 20 7946 0958")).toBe("+442079460958");
  });
});
