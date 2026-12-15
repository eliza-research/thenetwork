import { describe, expect, test } from "vitest";
import { canonicalStandingReference } from "../src/standing-intents.ts";

describe("net-standing-ref-trailing-dot", () => {
  test("net-standing-ref-trailing-dot", () => {
    expect(canonicalStandingReference("INT-ABCDEFGHIJKL.")).toBe("INT-ABCDEFGHIJKL");
    expect(canonicalStandingReference(" int - abcd efgh ijkl ")).toBe("INT-ABCDEFGHIJKL");
    expect(canonicalStandingReference("hello")).toBe("HELLO");
  });
});
