import { describe, expect, test } from "vitest";
import { canonicalStandingReference } from "../src/standing-intents.ts";

describe("net-standing-reference-underscore", () => {
  test("net-standing-reference-underscore", () => {
    expect(canonicalStandingReference("INT_ABCD_EFGH_IJKL")).toBe("INT-ABCDEFGHIJKL");
    expect(canonicalStandingReference("int abcd efgh ijkl")).toBe("INT-ABCDEFGHIJKL");
    expect(canonicalStandingReference("hello")).toBe("HELLO");
  });
});
