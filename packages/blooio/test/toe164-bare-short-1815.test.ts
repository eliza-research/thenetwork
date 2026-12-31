import { describe, expect, test } from "vitest";
import { toE164 } from "../src/phone.ts";

describe("toE164 bare numbers", () => {
  test("a bare short number is not international", () => {
    expect(toE164("55501012")).toBeNull();
    expect(toE164("555010123")).toBeNull();
  });

  test("bare NANP and bare international numbers still read", () => {
    expect(toE164("2125550101")).toBe("+12125550101");
    expect(toE164("12125550101")).toBe("+12125550101");
    expect(toE164("442071234567")).toBe("+442071234567");
    expect(toE164("+442071234567")).toBe("+442071234567");
  });
});
