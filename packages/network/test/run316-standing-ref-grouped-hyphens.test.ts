import { describe, expect, test } from "vitest";
import { canonicalStandingReference } from "../src/standing-intents.ts";

describe("standing-ref-grouped-hyphens", () => {
  test("standing-ref-grouped-hyphens", () => {
    expect(canonicalStandingReference("INT-ABCD-EFGH-IJKL")).toBe("INT-ABCDEFGHIJKL");
    expect(canonicalStandingReference("int abcd efgh ijkl")).toBe("INT-ABCDEFGHIJKL");
  });
});
