import { describe, expect, test } from "vitest";
import { maskPii } from "../src/pii.ts";

describe("core-pii-labelled-passport", () => {
  test("core-pii-labelled-passport", () => {
    { expect(maskPii("passport number X1234567")).not.toContain("X1234567"); expect(maskPii("drivers license D1234567")).not.toContain("D1234567"); expect(maskPii("license number: AB-123456")).not.toContain("AB-123456"); }
    { expect(maskPii("meet at 7 on 2026-01-01")).toContain("2026-01-01"); expect(maskPii("zip 10001")).toContain("10001"); }
  });
});
