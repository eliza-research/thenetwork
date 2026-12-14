import { describe, expect, test } from "vitest";
import { maskPii } from "../src/pii.ts";

describe("core-pii-fullwidth-digits", () => {
  test("core-pii-fullwidth-digits", () => {
    expect(maskPii("account \uFF11\uFF12\uFF13\uFF14\uFF15\uFF16\uFF17\uFF18")).not.toContain("\uFF11");
    expect(maskPii("account \uFF11\uFF12\uFF13\uFF14\uFF15\uFF16\uFF17\uFF18")).toContain("[number]");
    expect(maskPii("zip 94110")).toContain("94110");
  });
});
