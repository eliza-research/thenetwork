import { describe, expect, test } from "vitest";
import { addressCheckOf } from "../src/api/homeHelp.ts";

describe("addressCheckOf joiner characters", () => {
  test("an address written with ZWNJ or ZWJ passes the character check", () => {
    expect(addressCheckOf("خیابان ولی‌عصر ۱۲۳")).toBe("AddressOk");
    expect(addressCheckOf("12 Main St, Apt 4\u200dB")).toBe("AddressOk");
  });

  test("other format and control characters still fail", () => {
    expect(addressCheckOf("12 Main\u200bSt")).toBe("AddressBadChars");
    expect(addressCheckOf("12 Main St\u202e")).toBe("AddressBadChars");
    expect(addressCheckOf("12 Main St")).toBe("AddressOk");
  });
});
