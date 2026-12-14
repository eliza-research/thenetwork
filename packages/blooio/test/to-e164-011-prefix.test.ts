import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("011 international prefix", () => {
  test("011 dialling reads as the same E.164 number", () => {
    expect(toE164("011 44 20 7946 0958")).toBe("+442079460958");
    expect(toE164("011-1-212-555-0101")).toBe("+12125550101");
    expect(toE164("011 44 (0)20 7946 0958")).toBe("+442079460958");
    expect(normalizeAddress("011 44 20 7946 0958")).toBe("+442079460958");
  });
  test("other spellings keep their reading", () => {
    expect(toE164("+44 20 7946 0958")).toBe("+442079460958");
    expect(toE164("0044 20 7946 0958")).toBe("+442079460958");
    expect(toE164("212-555-0101")).toBe("+12125550101");
    expect(toE164("011")).toBeNull();
  });
});
