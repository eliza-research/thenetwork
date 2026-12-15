import { describe, expect, test } from "vitest";
import { maskPii } from "../src/pii.ts";

describe("core-ssn-parenthesised", () => {
  test("core-ssn-parenthesised", () => {
    { expect(maskPii("ssn (123) 45-6789 ok")).not.toContain("6789"); expect(maskPii("ssn (123) 45 6789 ok")).not.toContain("123"); }
    { expect(maskPii("ssn 123-45-6789 ok")).not.toContain("6789"); expect(maskPii("zip 94110 ok")).toContain("94110"); }
  });
});
