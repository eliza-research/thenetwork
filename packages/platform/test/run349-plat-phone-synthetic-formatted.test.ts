import { describe, expect, test } from "vitest";
import { isSyntheticPhone } from "../src/phone.ts";

describe("plat-phone-synthetic-formatted", () => {
  test("plat-phone-synthetic-formatted", () => {
    expect(isSyntheticPhone("(212) 555-0101")).toBe(true);
    expect(isSyntheticPhone("+1 212 555 0101")).toBe(true);
    expect(isSyntheticPhone("+12125550201")).toBe(false);
  });
});
