import { describe, expect, test } from "vitest";
import { maskPii } from "../src/pii.ts";

describe("core-pii-ssn-comma", () => {
  test("core-pii-ssn-comma", () => {
    expect(maskPii("ssn 123,45,6789 end")).not.toContain("123"); expect(maskPii("ssn 123,45,6789 end")).toContain("[REDACTED_SSN]");
    expect(maskPii("zip 10003")).toContain("10003"); expect(maskPii("ssn 123-45-6789")).toContain("[REDACTED_SSN]");
    expect(maskPii("ssn 123, 45, 6789 end")).toContain("[REDACTED_SSN]"); expect(maskPii("ssn 123, 45, 6789 end")).not.toContain("123"); expect(maskPii("ssn 123, 45-6789 end")).toContain("[REDACTED_SSN]");
  });
});
