import { describe, expect, test } from "vitest";
import { isSyntheticPhone } from "../src/phone.ts";

describe("platform-phone-synthetic-area", () => {
  test("platform-phone-synthetic-area", () => {
    expect(isSyntheticPhone("+19115550101")).toBe(false);
    expect(isSyntheticPhone("+12125550101")).toBe(true);
  });
});
