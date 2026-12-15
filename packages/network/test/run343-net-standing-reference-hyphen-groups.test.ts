import { describe, expect, test } from "vitest";
import { canonicalStandingReference, standingIntentCommand } from "../src/standing-intents.ts";

describe("net-standing-reference-hyphen-groups", () => {
  test("net-standing-reference-hyphen-groups", () => {
    expect(canonicalStandingReference("int-abcd-efgh-ijkl")).toBe("INT-ABCDEFGHIJKL");
    expect(canonicalStandingReference("INT - ABCD EFGH IJKL")).toBe("INT-ABCDEFGHIJKL");
    expect(canonicalStandingReference("INT-ABCDEFGHIJKL")).toBe("INT-ABCDEFGHIJKL");
    expect(standingIntentCommand("pause INT-ABCD-EFGH-IJKL")).toEqual({ kind: "PauseIntent", target: { kind: "reference", reference: "INT-ABCDEFGHIJKL" } });
    expect(standingIntentCommand("close INT-ABCD-EFGH-IJKL")).toEqual({ kind: "CloseIntent", target: { kind: "reference", reference: "INT-ABCDEFGHIJKL" } });
  });
});
