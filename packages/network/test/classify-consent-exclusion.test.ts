import { describe, expect, test } from "vitest";
import { consentOf, parseProbeReply } from "../src/classify.ts";

describe("consent exclusion conditions", () => {
  test("a yes that excludes a person, purpose or place stays open", () => {
    const conditioned = [
      "Yes, but not with him",
      "Yes, but not with a man",
      "Sure, but not with her",
      "Yes, but not alone with him",
      "Yes, but not for dating",
      "Yes, but not at his place",
      "Yes, just not with him",
      "Yes, though not with him",
      "Yes, not with him though",
      "Yes, not with him",
      "Sure, not with her",
      "Yes, but not at the park",
      "Yes, but not at a bar",
      "Yes, but without him",
      "Yes, but not him",
      "Yes but not w/ him",
      "Yes, but not as a date",
      "Sí, pero no con él",
    ];
    for (const sample of conditioned) {
      expect(consentOf(sample), sample).toEqual({ answer: "unclear", why: "conditional" });
    }
  });

  test("\"not with him anymore\" is a plain yes, not a condition", () => {
    // The bare "not with him" branch already exempts "anymore"; the
    // but/just/though branch did not, contradicting the pinned case above.
    for (const sample of [
      "Yes, but not with him anymore",
      "Yes, but not with her anymore",
      "Yes, just not with him anymore",
      "Yes, though not with him anymore",
      "Yes, but not with them anymore",
    ]) {
      expect(consentOf(sample), sample).toEqual({ answer: "yes", why: "affirm" });
    }
  });

  test("plain answers and time refusals keep their reading", () => {
    expect(consentOf("Yes")).toEqual({ answer: "yes", why: "affirm" });
    expect(consentOf("I'm not with him anymore. Yes!")).toEqual({ answer: "yes", why: "affirm" });
    expect(consentOf("No, not with him")).toEqual({ answer: "no", why: "refusal" });
    const options = [{ key: "thu", label: "Thursday", start: 1, end: 2 }, { key: "fri", label: "Friday", start: 3, end: 4 }];
    const timed = parseProbeReply("Yes, but not Friday", options);
    expect(timed.answer).toBe("yes");
    expect(timed.keys).toEqual(["thu"]);
    const person = parseProbeReply("Yes, but not with him", options);
    expect(person).toEqual({ answer: "unclear", keys: [], why: "conditional" });
    const venue = parseProbeReply("Yes, but not at the park", options);
    expect(venue).toEqual({ answer: "unclear", keys: [], why: "conditional" });
  });
});
