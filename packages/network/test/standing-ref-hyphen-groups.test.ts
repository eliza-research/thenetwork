import { describe, expect, test } from "vitest";
import { canonicalStandingReference, standingIntentCommand } from "../src/standing-intents.ts";

describe("standing reference hyphen-grouped code", () => {
  test("a code grouped in fours by hyphens reads like the canonical ref", () => {
    expect(canonicalStandingReference("INT-ABCD-EFGH-IJKL")).toBe("INT-ABCDEFGHIJKL");
    expect(canonicalStandingReference("int-abcd-efgh-ijkl")).toBe("INT-ABCDEFGHIJKL");
    expect(canonicalStandingReference("I-0123-4567-89ab")).toBe("INT-ABCDEFGHIJKL");
  });

  test("a pause command naming a hyphen-grouped reference resolves to it", () => {
    expect(standingIntentCommand("pause INT-ABCD-EFGH-IJKL")).toEqual({
      kind: "PauseIntent",
      target: { kind: "reference", reference: "INT-ABCDEFGHIJKL" },
    });
  });

  test("uneven or short hyphen groups still do not read", () => {
    expect(canonicalStandingReference("INT-ABC-DEFGH-IJKL")).toBe("INT-ABC-DEFGH-IJKL");
    expect(standingIntentCommand("pause INT-ABCD-EFGH-IJK")).toBeUndefined();
  });
});
