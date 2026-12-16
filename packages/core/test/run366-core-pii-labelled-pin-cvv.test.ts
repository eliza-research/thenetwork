import { describe, expect, test } from "vitest";
import { maskPii } from "../src/pii.ts";

describe("core-pii-labelled-pin-cvv", () => {
  test("core-pii-labelled-pin-cvv", () => {
    expect(maskPii("my pin is 4821 ok")).not.toContain("4821"); expect(maskPii("cvv: 123")).not.toContain("123"); expect(maskPii("passcode = 90210")).not.toContain("90210");
    expect(maskPii("room 4821")).toContain("4821"); expect(maskPii("zip 10001")).toContain("10001");
  });
});
