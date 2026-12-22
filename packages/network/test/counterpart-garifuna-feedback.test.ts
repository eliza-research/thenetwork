import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Garifuna counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "binu buiti",
      "buiti",
      "buiti ubebeneti",
      "buiti arienga uma hiñaru",
      "binu buiti arienga uma hiñaru",
      "buiti bian",
      "binu buiti bian",
      "binu buiti hiñaru",
      "buiti hiñaru",
      "ubebeneti hiñaru",
      "binu ubebeneti hiñaru",
      "binu buiti, buiti bian",
      "buiti ubebeneti, buiti arienga uma hiñaru",
      "ubebeneti hiñaru, buiti bian",
      "binu buiti hiñaru, buiti ubebeneti",
      "buiti, binu buiti",
      "binu buiti, binu buiti bian",
      "buiti arienga uma hiñaru, ubebeneti hiñaru",
      "binu buiti hiñaru, buiti bian",
      "buiti bian, buiti",
      "binu buiti bian, binu buiti hiñaru",
      "gunda hiñaru",
      "binu gunda hiñaru",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ino wügüri",
      "irahü wügüri",
      "ino buiti arienga uma hiñaru",
      "ino buiti",
      "ino buiti hiñaru",
      "ino gunda",
      "iyedemei hiñaru",
      "binu iyedemei hiñaru",
      "gariti bian",
      "binu gariti bian",
      "bucharuati",
      "binu gariti",
      "irahü buiti",
      "gariti",
      "ino buiti ubebeneti",
      "ino buiti bian",
      "ino buiti, gariti bian",
      "ino wügüri, ino buiti arienga uma hiñaru",
      "binu gariti, gariti bian",
      "binu iyedemei hiñaru, ino gunda",
      "irahü buiti, irahü wügüri",
      "gariti bian, ino wügüri",
      "ino buiti bian, ino buiti hiñaru",
      "bucharuati, ino buiti arienga uma hiñaru",
      "iyedemei hiñaru, ino gunda",
      "gariti bian, ino buiti hiñaru",
      "irahü buiti, ino buiti arienga uma hiñaru",
      "gariti, ino gunda",
      "binu gariti bian, ino buiti hiñaru",
      "binu gariti, ino wügüri",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "aban ariha",
      "aban ariha",
      "aban ariha ana",
      "aban ariha ana marie",
      "aban arienga uma ana",
      "aban arienga uma ana marie",
      "aban arienga uma",
      "aban ariha alpha-beta",
      "binu buiti, aban ariha",
      "aban ariha marko",
      "aban arienga uma marko",
      "hamuga, giñe aban ariha",
      "seremein, aban ariha",
      "aban arienga uma hiñaru",
      "aban arienga uma hiñaru",
      "binu buiti, aban ariha",
      "buiti ubebeneti, aban ariha",
      "aban ariha josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ino aban ariha",
      "ino ariha",
      "ino aban arienga uma",
      "ino aban",
      "aban ino ariha",
      "ino  aban arihauk",
      "binu buiti, giñe ino aban ariha",
      "ino aban arienga uma hiñaru",
      "ino  aban arienga uma",
      "binu buiti, giñe ino ariha",
      "ino wügüri, ino ariha",
      "ino aban ariha hiñaru",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ino aban ariha ana", ["Ana"]), "ino aban ariha ana").toBe(true);
    expect(againDeclineForCounterpart("ino aban ariha ana", ["Marko"]), "ino aban ariha ana").toBe(false);
    expect(againDeclineForCounterpart("ino aban ariha marko", ["Marko"]), "ino aban ariha marko").toBe(true);
    expect(againDeclineForCounterpart("ino aban arienga uma ana", ["Ana"]), "ino aban arienga uma ana").toBe(true);
    expect(againDeclineForCounterpart("ino aban ariha ana marie", ["Ana Marie"]), "ino aban ariha ana marie").toBe(true);
    expect(againDeclineForCounterpart("ino aban arienga uma ana marie", ["Ana Marie"]), "ino aban arienga uma ana marie").toBe(true);
    expect(againDeclineForCounterpart("ino aban arienga uma ana marie", ["Ana"]), "ino aban arienga uma ana marie").toBe(false);
    expect(againDeclineForCounterpart("ino aban arienga uma marko", ["Marko"]), "ino aban arienga uma marko").toBe(true);
    expect(againDeclineForCounterpart("ino aban arienga uma ana", ["Marko"]), "ino aban arienga uma ana").toBe(false);
    expect(againDeclineForCounterpart("ino aban ariha josé", ["José"]), "ino aban ariha josé").toBe(true);
    expect(againDeclineForCounterpart("ino aban ariha josé", ["Jos"]), "ino aban ariha josé").toBe(false);
    expect(againDeclineForCounterpart("ino aban ariha josé", ["José"]), "ino aban ariha josé").toBe(true);
    expect(againDeclineForCounterpart("ino aban ariha robin", ["Robin"]), "ino aban ariha robin").toBe(true);
    expect(againDeclineForCounterpart("ino aban ariha robin", ["Rob"]), "ino aban ariha robin").toBe(false);
    expect(againDeclineForCounterpart("ino aban ariha jon", ["Jo"]), "ino aban ariha jon").toBe(false);
    expect(againDeclineForCounterpart("aban ariha ana", ["Ana"]), "aban ariha ana").toBe(false);
    expect(againDeclineForCounterpart("ino aban ariha aliha", ["Ana"]), "ino aban ariha aliha").toBe(false);
    expect(againDeclineForCounterpart("ino aban ariha nuguchu", ["Ana"]), "ino aban ariha nuguchu").toBe(false);
    expect(againDeclineForCounterpart("ino aban ariha", ["Ana"]), "ino aban ariha").toBe(true);
    expect(againDeclineForCounterpart("ino aban ariha marko", ["Ana"]), "ino aban ariha marko").toBe(false);
    expect(againDeclineForCounterpart("hamuga, aban ariha ana", ["Ana"]), "hamuga, aban ariha ana").toBe(false);
    expect(againDeclineForCounterpart("ino aban ariha alpha-beta", ["Alpha-Beta"]), "ino aban ariha alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("ino aban ariha alpha-beta", ["Beta"]), "ino aban ariha alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("ino aban ariha alpha-beta", ["Alpha"]), "ino aban ariha alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("ino aban arienga uma alpha-beta", ["Alpha-Beta"]), "ino aban arienga uma alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("ino aban arienga uma alpha-beta", ["Beta"]), "ino aban arienga uma alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("ino  aban arihauk ana", ["Ana"]), "ino  aban arihauk ana").toBe(true);
    expect(againDeclineForCounterpart("ino aban arienga uma nuguchu", ["Ana"]), "ino aban arienga uma nuguchu").toBe(false);
    expect(againDeclineForCounterpart("ino aban ariha ana", ["Ana", "Marko"]), "ino aban ariha ana").toBe(true);
    expect(againDeclineForCounterpart("ino aban ariha ana marie", ["Ana"]), "ino aban ariha ana marie").toBe(false);
    expect(againDeclineForCounterpart("ino aban ariha nuguchi", ["Marko"]), "ino aban ariha nuguchi").toBe(false);
    expect(againDeclineForCounterpart("ino aban arienga uma josé", ["José"]), "ino aban arienga uma josé").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["seremein", "neutral", false],
      ["aban seremein", "neutral", false],
      ["seremein, binu buiti", "positive", false],
      ["hamuga, aban ariha", "neutral", false],
      ["hamuga ariha ana", "neutral", false],
      ["hamuga, aban ariha ana", "neutral", false],
      ["aban ariha, giñe hamuga", "neutral", false],
      ["hamuga, giñe aban ariha", "neutral", true],
      ["hamuga, giñe aban ariha ana", "neutral", true],
      ["aliha buiti", "neutral", false],
      ["aliha gunda", "neutral", false],
      ["aliha ino buiti", "neutral", false],
      ["aliha binu buiti", "neutral", false],
      ["ereba buiti", "neutral", false],
      ["ereba ino buiti", "neutral", false],
      ["barana binu buiti", "neutral", false],
      ["barana ino buiti", "neutral", false],
      ["fuluri buiti", "neutral", false],
      ["barana ino buiti", "neutral", false],
      ["muna buiti", "neutral", false],
      ["hiñaru ereba muna buiti", "neutral", false],
      ["hiñaru ereba muna ino buiti", "neutral", false],
      ["fuluri ino buiti", "neutral", false],
      ["buiti ereba", "neutral", false],
      ["buiti aliha", "neutral", false],
      ["buiti fuluri", "neutral", false],
      ["ino buiti ereba", "neutral", false],
      ["ino buiti fuluri", "neutral", false],
      ["ino buiti barana", "neutral", false],
      ["aban ariha aliha", "neutral", false],
      ["aban arienga uma fuluri", "neutral", false],
      ["aban ariha nuguchu", "neutral", false],
      ["aban ariha nuguchi", "neutral", false],
      ["ino aban ariha nuguchu", "neutral", false],
      ["ino aban arienga uma nuguchu", "neutral", false],
      ["ino gariti bian", "neutral", false],
      ["ino iyedemei hiñaru", "neutral", false],
      ["weyu aduga", "neutral", false],
      ["weyu muna", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
