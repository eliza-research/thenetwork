import { describe, expect, test } from "vitest";
import { addressCheckOf } from "../src/api/homeHelp.ts";

describe("ui-homehelp-address-newline", () => {
  test("ui-homehelp-address-newline", () => {
    expect(addressCheckOf("123 Main St\nApt 4")).toBe("AddressOk");
    expect(addressCheckOf("123 Main St\u0007")).toBe("AddressBadChars");
  });
});
