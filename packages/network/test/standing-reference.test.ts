import { describe, expect, it } from "vitest";
import { canonicalStandingReference } from "../src/standing-intents.js";

describe("canonicalStandingReference", () => {
  it("re-encodes an exact legacy reference", () => {
    expect(canonicalStandingReference("I-0123456789ab")).toBe("INT-ABCDEFGHIJKL");
  });

  it("accepts a lowercase, padded current reference", () => {
    expect(canonicalStandingReference("  int-abcdefghijkl  ")).toBe("INT-ABCDEFGHIJKL");
  });

  it("does not mangle a malformed punctuation form into a genuine reference", () => {
    expect(canonicalStandingReference("I-0!1!2!3!4!5!6!7!8!9!a!b!")).not.toBe("INT-ABCDEFGHIJKL");
  });

  it.each(["I-!!!!!!!!!!!!", "I-0123", "I-0123456789abc", "I-0123456789ag"])(
    "leaves %s unchanged",
    (supplied) => {
      expect(canonicalStandingReference(supplied)).toBe(supplied.toUpperCase());
    },
  );
});
