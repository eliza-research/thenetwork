import { describe, expect, test } from "vitest";
import { canonicalStandingReference, standingIntentCommand } from "../src/standing-intents.ts";

describe("standing reference internal spacing", () => {
  test("spacing around the hyphen and grouped code letters read like the canonical ref", () => {
    expect(canonicalStandingReference("INT-ABCDEFGHIJKL")).toBe("INT-ABCDEFGHIJKL");
    expect(canonicalStandingReference("INT - ABCDEFGHIJKL")).toBe("INT-ABCDEFGHIJKL");
    expect(canonicalStandingReference("int- abcd efgh ijkl")).toBe("INT-ABCDEFGHIJKL");
    expect(canonicalStandingReference("I-0123 4567 89ab")).toBe("INT-ABCDEFGHIJKL");
  });

  test("a pause command naming a spaced reference resolves to it", () => {
    expect(standingIntentCommand("pause INT - ABCD EFGH IJKL")).toEqual({
      kind: "PauseIntent",
      target: { kind: "reference", reference: "INT-ABCDEFGHIJKL" },
    });
    expect(standingIntentCommand("pause 2")).toEqual({
      kind: "PauseIntent",
      target: { kind: "position", position: 2 },
    });
  });

  test("malformed references still do not read", () => {
    expect(canonicalStandingReference("INT ABCDEFGHIJKL")).toBe("INT ABCDEFGHIJKL");
    expect(canonicalStandingReference("I-0!1!2!3!4!5!6!7!8!9!a!b!")).not.toBe("INT-ABCDEFGHIJKL");
    expect(standingIntentCommand("pause INT-ABCDEFGHIJK")).toBeUndefined();
  });
});
