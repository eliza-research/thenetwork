import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Hausa counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "mai kyau sosai",
      "mai kyau",
      "muna da farin ciki",
      "magana mai sauki",
      "magana mai sauki sosai",
      "ina da farin ciki",
      "ina da farin ciki sosai",
      "mace mai kyau sosai",
      "mace mai kyau",
      "mace kyakkyawa",
      "mace kyakkyawa sosai",
      "mai kyau sosai, ina da farin ciki",
      "muna da farin ciki, magana mai sauki",
      "mace kyakkyawa, ina da farin ciki",
      "mace mai kyau sosai, muna da farin ciki",
      "mai kyau, mai kyau sosai",
      "mai kyau sosai, ina da farin ciki sosai",
      "magana mai sauki, mace kyakkyawa",
      "mace mai kyau sosai, ina da farin ciki",
      "ina da farin ciki, mai kyau",
      "ina da farin ciki sosai, mace mai kyau sosai",
      "mace mai farin ciki",
      "mace mai farin ciki sosai",
      "mai kyau da gaske",
      "mace mai kyau da gaske",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "babu mutum",
      "mutane kadan",
      "magana mai wahala",
      "ba mai kyau ba",
      "mace ba mai kyau ba",
      "ba ni da farin ciki",
      "mace tana yin karya",
      "mace tana yin karya sosai",
      "ba ni da lafiya",
      "ba ni da lafiya kwata-kwata",
      "akwai zafi",
      "ba ni da lafiya kwata-kwata",
      "mai kyau kadan",
      "ba ni da lafiya",
      "ba mu da farin ciki",
      "ba mai kyau ba kwata-kwata",
      "ba mai kyau ba, ba ni da lafiya",
      "babu mutum, magana mai wahala",
      "ba ni da lafiya kwata-kwata, ba ni da lafiya",
      "mace tana yin karya sosai, ba ni da farin ciki",
      "mai kyau kadan, mutane kadan",
      "ba ni da lafiya, babu mutum",
      "ba mai kyau ba kwata-kwata, mace ba mai kyau ba",
      "akwai zafi, magana mai wahala",
      "mace tana yin karya, ba ni da farin ciki",
      "ba ni da lafiya, mace ba mai kyau ba",
      "mai kyau kadan, magana mai wahala",
      "ba ni da lafiya, ba ni da farin ciki",
      "ba ni da lafiya kwata-kwata, mace ba mai kyau ba",
      "ba ni da lafiya kwata-kwata, babu mutum",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "mu sake haduwa",
      "mu sake haduwa",
      "ina so in sake ganin ana",
      "ina so in sake ganin ana marie",
      "ina so in sake magana da ana",
      "ina so in sake magana da ana marie",
      "mu sake magana",
      "ina so in sake ganin alpha-beta",
      "mai kyau sosai, mu sake haduwa",
      "ina so in sake ganin marko",
      "ina so in sake magana da marko",
      "ban gane ba, amma mu sake haduwa",
      "sai an jima, mu sake haduwa",
      "ina so in sake magana da mace",
      "ina so in sake magana da mace",
      "mai kyau sosai, mu sake haduwa",
      "muna da farin ciki, mu sake haduwa",
      "ina so in sake ganin josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ba na so in sake ganin ta ba",
      "ba na so in sake ganin ta ba",
      "ba na so in sake magana ba",
      "ba na so kwata-kwata",
      "ba na so in sake magana ba",
      "ba  na so in sake ganin ta ba",
      "mai kyau sosai, amma ba na so in sake ganin ta ba",
      "ba na so in sake magana da mace ba",
      "ba  na so in sake magana ba",
      "mai kyau sosai, amma ba na so in sake ganin ta ba",
      "babu mutum, ba na so in sake ganin ta ba",
      "ba na so in sake ganin mace ba",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ba na so in sake ganin ana ba", ["Ana"]), "ba na so in sake ganin ana ba").toBe(true);
    expect(againDeclineForCounterpart("ba na so in sake ganin ana ba", ["Marko"]), "ba na so in sake ganin ana ba").toBe(false);
    expect(againDeclineForCounterpart("ba na so in sake ganin marko ba", ["Marko"]), "ba na so in sake ganin marko ba").toBe(true);
    expect(againDeclineForCounterpart("ba na so in sake magana da ana ba", ["Ana"]), "ba na so in sake magana da ana ba").toBe(true);
    expect(againDeclineForCounterpart("ba na so in sake ganin ana marie ba", ["Ana Marie"]), "ba na so in sake ganin ana marie ba").toBe(true);
    expect(againDeclineForCounterpart("ba na so in sake magana da ana marie ba", ["Ana Marie"]), "ba na so in sake magana da ana marie ba").toBe(true);
    expect(againDeclineForCounterpart("ba na so in sake magana da ana marie ba", ["Ana"]), "ba na so in sake magana da ana marie ba").toBe(false);
    expect(againDeclineForCounterpart("ba na so in sake magana da marko ba", ["Marko"]), "ba na so in sake magana da marko ba").toBe(true);
    expect(againDeclineForCounterpart("ba na so in sake magana da ana ba", ["Marko"]), "ba na so in sake magana da ana ba").toBe(false);
    expect(againDeclineForCounterpart("ba na so in sake ganin josé ba", ["José"]), "ba na so in sake ganin josé ba").toBe(true);
    expect(againDeclineForCounterpart("ba na so in sake ganin josé ba", ["Jos"]), "ba na so in sake ganin josé ba").toBe(false);
    expect(againDeclineForCounterpart("ba na so in sake ganin josé ba", ["José"]), "ba na so in sake ganin josé ba").toBe(true);
    expect(againDeclineForCounterpart("ba na so in sake ganin robin ba", ["Robin"]), "ba na so in sake ganin robin ba").toBe(true);
    expect(againDeclineForCounterpart("ba na so in sake ganin robin ba", ["Rob"]), "ba na so in sake ganin robin ba").toBe(false);
    expect(againDeclineForCounterpart("ba na so in sake ganin jon ba", ["Jo"]), "ba na so in sake ganin jon ba").toBe(false);
    expect(againDeclineForCounterpart("ina so in sake ganin ana", ["Ana"]), "ina so in sake ganin ana").toBe(false);
    expect(againDeclineForCounterpart("ba na so in sake ganin harshe ba", ["Ana"]), "ba na so in sake ganin harshe ba").toBe(false);
    expect(againDeclineForCounterpart("ba na so in sake ganin uwa ba", ["Ana"]), "ba na so in sake ganin uwa ba").toBe(false);
    expect(againDeclineForCounterpart("ba na so in sake ganin ta ba", ["Ana"]), "ba na so in sake ganin ta ba").toBe(true);
    expect(againDeclineForCounterpart("ba na so in sake ganin marko ba", ["Ana"]), "ba na so in sake ganin marko ba").toBe(false);
    expect(againDeclineForCounterpart("ban gane ba, ina so in sake ganin ana", ["Ana"]), "ban gane ba, ina so in sake ganin ana").toBe(false);
    expect(againDeclineForCounterpart("ba na so in sake ganin alpha-beta ba", ["Alpha-Beta"]), "ba na so in sake ganin alpha-beta ba").toBe(true);
    expect(againDeclineForCounterpart("ba na so in sake ganin alpha-beta ba", ["Beta"]), "ba na so in sake ganin alpha-beta ba").toBe(false);
    expect(againDeclineForCounterpart("ba na so in sake ganin alpha-beta ba", ["Alpha"]), "ba na so in sake ganin alpha-beta ba").toBe(false);
    expect(againDeclineForCounterpart("ba na so in sake magana da alpha-beta ba", ["Alpha-Beta"]), "ba na so in sake magana da alpha-beta ba").toBe(true);
    expect(againDeclineForCounterpart("ba na so in sake magana da alpha-beta ba", ["Beta"]), "ba na so in sake magana da alpha-beta ba").toBe(false);
    expect(againDeclineForCounterpart("ba na so in sake ganin  ana ba", ["Ana"]), "ba na so in sake ganin  ana ba").toBe(true);
    expect(againDeclineForCounterpart("ba na so in sake magana da uwa ba", ["Ana"]), "ba na so in sake magana da uwa ba").toBe(false);
    expect(againDeclineForCounterpart("ba na so in sake ganin ana ba", ["Ana", "Marko"]), "ba na so in sake ganin ana ba").toBe(true);
    expect(againDeclineForCounterpart("ba na so in sake ganin ana marie ba", ["Ana"]), "ba na so in sake ganin ana marie ba").toBe(false);
    expect(againDeclineForCounterpart("ba na so in sake ganin uba ba", ["Marko"]), "ba na so in sake ganin uba ba").toBe(false);
    expect(againDeclineForCounterpart("ba na so in sake magana da josé ba", ["José"]), "ba na so in sake magana da josé ba").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["sai an jima", "neutral", false],
      ["sai an jima", "neutral", false],
      ["na gode sosai, sai an jima", "neutral", false],
      ["sai an jima, mai kyau sosai", "positive", false],
      ["ban gane ba, mu sake haduwa", "neutral", false],
      ["ban gane ba ina so in sake ganin ana", "neutral", false],
      ["ban gane ba, ina so in sake ganin ana", "neutral", false],
      ["mu sake haduwa, amma ban gane ba", "neutral", false],
      ["ban gane ba, amma mu sake haduwa", "neutral", true],
      ["ban gane ba, amma ina so in sake ganin ana", "neutral", true],
      ["harshe mai kyau", "neutral", false],
      ["harshe mai farin ciki", "neutral", false],
      ["harshe ba mai kyau ba", "neutral", false],
      ["harshe mai kyau sosai", "neutral", false],
      ["abinci mai kyau", "neutral", false],
      ["abinci ba mai kyau ba", "neutral", false],
      ["wata mai kyau sosai", "neutral", false],
      ["wata ba mai kyau ba", "neutral", false],
      ["fure mai kyau", "neutral", false],
      ["wata ba mai kyau ba", "neutral", false],
      ["gida mai kyau", "neutral", false],
      ["mace abinci gida mai kyau", "neutral", false],
      ["mace abinci gida ba mai kyau ba", "neutral", false],
      ["fure ba mai kyau ba", "neutral", false],
      ["abinci mai kyau", "neutral", false],
      ["harshe mai kyau", "neutral", false],
      ["fure mai kyau", "neutral", false],
      ["abinci ba mai kyau ba", "neutral", false],
      ["fure ba mai kyau ba", "neutral", false],
      ["wata ba mai kyau ba", "neutral", false],
      ["ina so in sake ganin harshe", "neutral", false],
      ["ina so in sake magana da fure", "neutral", false],
      ["ina so in sake ganin uwa", "neutral", false],
      ["ina so in sake ganin uba", "neutral", false],
      ["ba na so in sake ganin uwa ba", "neutral", false],
      ["ba na so in sake magana da uwa ba", "neutral", false],
      ["ba ni da ciwo", "neutral", false],
      ["mace ba ta yin karya ba", "neutral", false],
      ["barka da safiya", "neutral", false],
      ["safiya gida", "neutral", false],
      ["sannu", "neutral", false],
      ["na yi farin cikin haduwa da kai", "neutral", false],
      ["sai gobe", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
