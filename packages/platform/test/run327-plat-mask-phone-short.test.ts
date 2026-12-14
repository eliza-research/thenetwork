import { describe, expect, test } from "vitest";
import { maskPhone } from "../src/phone.ts";

describe("plat-mask-phone-short", () => {
  test("plat-mask-phone-short", () => {
    expect(maskPhone("123")).toBe("+1 •••-•••-••••"); expect(maskPhone("+442071234567")).not.toContain("4567");
    expect(maskPhone("+12125550101")).toBe("+1 •••-•••-0101");
  });
});
