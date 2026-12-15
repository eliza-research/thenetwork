import { describe, expect, test } from "vitest";
import { maskPii } from "../src/pii.ts";

describe("core-pii-colon-ssn", () => {
  test("core-pii-colon-ssn", () => {
    { expect(maskPii("ssn 123:45:6789 ok")).not.toContain("123:45:6789"); expect(maskPii("ssn 123:45:6789 ok")).toContain("[REDACTED_SSN]"); }
    { expect(maskPii("at 12:45 today")).toContain("12:45"); expect(maskPii("zip 10001")).toContain("10001"); }
  });
});
