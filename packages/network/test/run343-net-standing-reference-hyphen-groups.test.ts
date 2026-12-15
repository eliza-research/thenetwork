import { describe, expect, test } from "vitest";
import { canonicalStandingReference } from "../src/standing-intents.ts";

describe("net-standing-reference-hyphen-groups", () => {
  test("net-standing-reference-hyphen-groups", () => {
    expect(canonicalStandingReference("int-abcd-efgh-ijkl")).toBe("INT-ABCDEFGHIJKL");
    expect(canonicalStandingReference("INT - ABCD EFGH IJKL")).toBe("INT-ABCDEFGHIJKL");
    expect(canonicalStandingReference("INT-ABCDEFGHIJKL")).toBe("INT-ABCDEFGHIJKL");
  });
});
