import { describe, expect, test } from "vitest";
import { maskPhone } from "../src/phone.ts";

describe("maskPhone", () => {
  test("a value that is not a +1 E.164 number is fully masked", () => {
    expect(maskPhone("123")).toBe("+1 •••-•••-••••");
    expect(maskPhone("")).toBe("+1 •••-•••-••••");
    expect(maskPhone("+442071234567")).toBe("+1 •••-•••-••••");
    expect(maskPhone("2125550101")).toBe("+1 •••-•••-••••");
  });
  test("a +1 number still shows only its last four", () => {
    expect(maskPhone("+12125550101")).toBe("+1 •••-•••-0101");
  });
});
