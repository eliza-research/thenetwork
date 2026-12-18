import { describe, expect, test } from "vitest";
import { toE164 } from "../src/api/join.ts";

describe("toE164 fullwidth digits", () => {
  test("a number typed with fullwidth digits reads as the same US number", () => {
    expect(toE164("２１２５５５０１０１")).toBe("+12125550101");
    expect(toE164("＋１ （２１２） ５５５-０１０１")).toBe("+12125550101");
    expect(toE164("212５550101")).toBe("+12125550101");
  });

  test("an ordinary or invalid number reads as before", () => {
    expect(toE164("(212) 555-0101")).toBe("+12125550101");
    expect(toE164("1-212-555-0101")).toBe("+12125550101");
    expect(toE164("０１２５５５０１０１")).toBeNull();
    expect(toE164("212-555-010")).toBeNull();
  });
});
