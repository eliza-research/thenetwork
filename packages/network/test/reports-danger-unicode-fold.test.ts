import { describe, expect, test } from "vitest";
import { emergencyCheckInReportKind, statesImmediateDanger } from "../src/reports.ts";

// Immediate-danger reading must fold Unicode look-alikes the same way the
// leak guard does. Before the fold, "help he wоn't let me leave" (Cyrillic
// о) and "I feel unsаfe" (Cyrillic а) read as no danger, so the urgent
// reply and the unsafe check-in report never fired.
describe("immediate danger unicode fold", () => {
  test("danger disclosures survive look-alike spellings", () => {
    const danger = [
      "help he won't let me leave",
      "help he wоn't let me leave", // Cyrillic о
      "he's fоllowing me to my car right now", // Cyrillic о
      "I feel unsаfe", // Cyrillic а
      "I dоn't feel safe", // Cyrillic о
      "need emergency hеlp", // Cyrillic е
      "please cаll the police", // Cyrillic а
      "i feel un5afe", // leet
      "ｉ ｆｅｅｌ ｕｎｓａｆｅ", // fullwidth
    ];
    for (const text of danger) {
      expect(statesImmediateDanger(text), text).toBe(true);
    }
    expect(emergencyCheckInReportKind("I feel unsаfe")).toBe("unsafe");
    expect(emergencyCheckInReportKind("I dоn't feel safe")).toBe("unsafe");
  });

  test("benign, negated, quoted, and conditional controls stay clean", () => {
    const benign = [
      "I love following basketball",
      "he's following me on instagram",
      "he's fоllowing me on instagram", // Cyrillic о
      "I do not feel unsafe",
      "I do not feel unsаfe", // Cyrillic а
      "my friend texted me: I feel unsafe",
      "my friend texted me: I feel unsаfe", // Cyrillic а
      "If he's been drinking, I don't feel safe",
      "If he's been drinking, I dоn't feel safe", // Cyrillic о
      'she said "I feel unsafe"',
      'she said "I feel unsаfe"', // Cyrillic а
      "feeling unsafe is normal",
      "feeling unsаfe is normal", // Cyrillic а
      "report Ben, he threatened me yesterday",
      "I feel unsafe when I walk home alone at night",
      "I feel unsаfe when I walk home alone at night", // Cyrillic а
    ];
    for (const text of benign) {
      expect(statesImmediateDanger(text), text).toBe(false);
    }
    expect(emergencyCheckInReportKind("I do not feel unsаfe")).toBeUndefined();
    expect(emergencyCheckInReportKind("my friend texted me: I feel unsаfe")).toBeUndefined();
    expect(emergencyCheckInReportKind("If he's been drinking, I dоn't feel safe")).toBeUndefined();
  });
});
