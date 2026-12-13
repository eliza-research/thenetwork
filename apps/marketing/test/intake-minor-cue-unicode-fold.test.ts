import { describe, expect, test } from "vitest";
import { scoreIntakeCandidate } from "../src/intake-bridge.ts";

// Intake minor-cue reading must fold Unicode look-alikes the same way the
// leak guard does. Before the fold, "still in hіgh school" (Cyrillic і)
// scored as a qualified adult candidate because MINOR_CUE_RE only read the
// raw text, so a self-declared minor was not suppressed at intake.
const BASE = {
  city: "nyc",
  targetAppId: "slop" as const,
  sourcePlatform: "linkedin",
  statedAge: null,
  verifiedWorkEmail: true,
  tier1PublicProof: true,
  attendedIrlEvent: true,
  confirmedTimeWithin24h: true,
  valueDelivered: true,
  explicitPositiveSignal: true,
};

describe("intake minor cue unicode fold", () => {
  test("minor cues survive look-alike spellings and suppress", () => {
    const cues = [
      "still in high school, building a gallery project in Brooklyn, confirmed Thursday",
      "still in hіgh school, building a gallery project in Brooklyn, confirmed Thursday", // Cyrillic і
      "still in ｈｉｇｈ school, building a gallery project in Brooklyn, confirmed Thursday", // fullwidth
      "still in high sch00l, building a gallery project in Brooklyn, confirmed Thursday", // leet
      "still in h i g h school, building a gallery project in Brooklyn, confirmed Thursday", // spaced
      "still in middle schοol, building a gallery project in Brooklyn, confirmed Thursday", // Greek ο
      "I am und3r 18 and building a gallery project in Brooklyn, confirmed Thursday", // leet
      "just a t33nager building a gallery project in Brooklyn, confirmed Thursday", // leet
      "looking for a prоm date, building a gallery project in Brooklyn, confirmed Thursday", // Cyrillic о
      "17 ｙ／ｏ building a gallery project in Brooklyn, confirmed Thursday", // fullwidth y/o
    ];
    for (const replyOrBioText of cues) {
      const result = scoreIntakeCandidate({ ...BASE, replyOrBioText });
      expect(result.isMinorSignal, replyOrBioText).toBe(true);
      expect(result.qualified, replyOrBioText).toBe(false);
      expect(result.recommendedStatus, replyOrBioText).toBe("suppressed");
    }
  });

  test("adult and benign controls stay clean", () => {
    const controls = [
      "28, engineer building a Brooklyn gallery workshop, confirmed Thursday at 7pm, can I stay in the loop?",
      "graduate of a school of design, minority-owned studio in Brooklyn, confirmed Thursday",
      "18 y/o engineer building a Brooklyn gallery workshop, confirmed Thursday",
      "high five from a school of design graduate building in Brooklyn, confirmed Thursday",
    ];
    for (const replyOrBioText of controls) {
      const result = scoreIntakeCandidate({ ...BASE, replyOrBioText });
      expect(result.isMinorSignal, replyOrBioText).toBe(false);
      expect(result.recommendedStatus, replyOrBioText).not.toBe("suppressed");
    }
  });
});
