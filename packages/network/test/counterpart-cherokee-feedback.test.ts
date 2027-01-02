import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Cherokee counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "osda udohiyu",
      "osda",
      "osda uwoduhi",
      "agehya gawoniha osda",
      "agehya gawoniha osda udohiyu",
      "osda aliheligi",
      "osda udohiyu aliheligi",
      "agehya osda udohiyu",
      "agehya osda",
      "agehya uwoduhi",
      "agehya uwoduhi udohiyu",
      "osda udohiyu, osda aliheligi",
      "osda uwoduhi, agehya gawoniha osda",
      "agehya uwoduhi, osda aliheligi",
      "agehya osda udohiyu, osda uwoduhi",
      "osda, osda udohiyu",
      "osda udohiyu, osda udohiyu aliheligi",
      "agehya gawoniha osda, agehya uwoduhi",
      "agehya osda udohiyu, osda aliheligi",
      "osda aliheligi, osda",
      "osda udohiyu aliheligi, agehya osda udohiyu",
      "agehya aliheligi",
      "agehya aliheligi udohiyu",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "tla asiyvwi",
      "usdi asiyvwi",
      "agehya gawoniha uyoi",
      "tla osda yigi",
      "agehya tla osda yigi",
      "tla yaliheligi",
      "agehya gagoga",
      "agehya gagoga udohiyu",
      "utlvgi",
      "utlvgi udohiyu",
      "udilega",
      "utlvgi udohiyu",
      "usdi osda",
      "utlvgi",
      "tla osda uwoduhi",
      "tla osda aliheligi",
      "tla osda yigi, utlvgi",
      "tla asiyvwi, agehya gawoniha uyoi",
      "utlvgi udohiyu, utlvgi",
      "agehya gagoga udohiyu, tla yaliheligi",
      "usdi osda, usdi asiyvwi",
      "utlvgi, tla asiyvwi",
      "tla osda aliheligi, agehya tla osda yigi",
      "udilega, agehya gawoniha uyoi",
      "agehya gagoga, tla yaliheligi",
      "utlvgi, agehya tla osda yigi",
      "usdi osda, agehya gawoniha uyoi",
      "utlvgi, tla yaliheligi",
      "utlvgi udohiyu, agehya tla osda yigi",
      "utlvgi udohiyu, tla asiyvwi",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "igalugi",
      "igalugi",
      "igalugi ana",
      "igalugi ana marie",
      "igawoniha ana",
      "igawoniha ana marie",
      "igawoniha",
      "igalugi alpha-beta",
      "osda udohiyu, igalugi",
      "igalugi marko",
      "igawoniha marko",
      "tla yigoliga, asehno igalugi",
      "donadagohvi, igalugi",
      "igawoniha agehya",
      "igawoniha agehya",
      "osda udohiyu, igalugi",
      "osda uwoduhi, igalugi",
      "igalugi josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "tla yigalugi",
      "tla yigalugi",
      "tla yigawoniha",
      "tla yuduliha",
      "tla yigawoniha",
      "tla  yigalugi",
      "osda udohiyu, asehno tla yigalugi",
      "tla yigawoniha agehya",
      "tla  yigawoniha",
      "osda udohiyu, asehno tla yigalugi",
      "tla asiyvwi, tla yigalugi",
      "tla yigalugi agehya",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("tla yigalugi ana", ["Ana"]), "tla yigalugi ana").toBe(true);
    expect(againDeclineForCounterpart("tla yigalugi ana", ["Marko"]), "tla yigalugi ana").toBe(false);
    expect(againDeclineForCounterpart("tla yigalugi marko", ["Marko"]), "tla yigalugi marko").toBe(true);
    expect(againDeclineForCounterpart("tla yigawoniha ana", ["Ana"]), "tla yigawoniha ana").toBe(true);
    expect(againDeclineForCounterpart("tla yigalugi ana marie", ["Ana Marie"]), "tla yigalugi ana marie").toBe(true);
    expect(againDeclineForCounterpart("tla yigawoniha ana marie", ["Ana Marie"]), "tla yigawoniha ana marie").toBe(true);
    expect(againDeclineForCounterpart("tla yigawoniha ana marie", ["Ana"]), "tla yigawoniha ana marie").toBe(false);
    expect(againDeclineForCounterpart("tla yigawoniha marko", ["Marko"]), "tla yigawoniha marko").toBe(true);
    expect(againDeclineForCounterpart("tla yigawoniha ana", ["Marko"]), "tla yigawoniha ana").toBe(false);
    expect(againDeclineForCounterpart("tla yigalugi josé", ["José"]), "tla yigalugi josé").toBe(true);
    expect(againDeclineForCounterpart("tla yigalugi josé", ["Jos"]), "tla yigalugi josé").toBe(false);
    expect(againDeclineForCounterpart("tla yigalugi josé", ["José"]), "tla yigalugi josé").toBe(true);
    expect(againDeclineForCounterpart("tla yigalugi robin", ["Robin"]), "tla yigalugi robin").toBe(true);
    expect(againDeclineForCounterpart("tla yigalugi robin", ["Rob"]), "tla yigalugi robin").toBe(false);
    expect(againDeclineForCounterpart("tla yigalugi jon", ["Jo"]), "tla yigalugi jon").toBe(false);
    expect(againDeclineForCounterpart("igalugi ana", ["Ana"]), "igalugi ana").toBe(false);
    expect(againDeclineForCounterpart("tla igalugi gawonihisdi", ["Ana"]), "tla igalugi gawonihisdi").toBe(false);
    expect(againDeclineForCounterpart("tla yigalugi etsi", ["Ana"]), "tla yigalugi etsi").toBe(false);
    expect(againDeclineForCounterpart("tla yigalugi", ["Ana"]), "tla yigalugi").toBe(true);
    expect(againDeclineForCounterpart("tla yigalugi marko", ["Ana"]), "tla yigalugi marko").toBe(false);
    expect(againDeclineForCounterpart("tla yigoliga, igalugi ana", ["Ana"]), "tla yigoliga, igalugi ana").toBe(false);
    expect(againDeclineForCounterpart("tla yigalugi alpha-beta", ["Alpha-Beta"]), "tla yigalugi alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("tla yigalugi alpha-beta", ["Beta"]), "tla yigalugi alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("tla yigalugi alpha-beta", ["Alpha"]), "tla yigalugi alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("tla yigawoniha alpha-beta", ["Alpha-Beta"]), "tla yigawoniha alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("tla yigawoniha alpha-beta", ["Beta"]), "tla yigawoniha alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("tla yigalugi  ana", ["Ana"]), "tla yigalugi  ana").toBe(true);
    expect(againDeclineForCounterpart("tla yigawoniha etsi", ["Ana"]), "tla yigawoniha etsi").toBe(false);
    expect(againDeclineForCounterpart("tla yigalugi ana", ["Ana", "Marko"]), "tla yigalugi ana").toBe(true);
    expect(againDeclineForCounterpart("tla yigalugi ana marie", ["Ana"]), "tla yigalugi ana marie").toBe(false);
    expect(againDeclineForCounterpart("tla yigalugi edoda", ["Marko"]), "tla yigalugi edoda").toBe(false);
    expect(againDeclineForCounterpart("tla yigawoniha josé", ["José"]), "tla yigawoniha josé").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["donadagohvi", "neutral", false],
      ["wado donadagohvi", "neutral", false],
      ["donadagohvi, osda udohiyu", "positive", false],
      ["tla yigoliga, igalugi", "neutral", false],
      ["tla yigoliga igalugi ana", "neutral", false],
      ["tla yigoliga, igalugi ana", "neutral", false],
      ["igalugi, asehno tla yigoliga", "neutral", false],
      ["tla yigoliga, asehno igalugi", "neutral", true],
      ["tla yigoliga, asehno igalugi ana", "neutral", true],
      ["gawonihisdi osda", "neutral", false],
      ["gawonihisdi aliheligi", "neutral", false],
      ["gawonihisdi tla osda yigi", "neutral", false],
      ["gawonihisdi osda udohiyu", "neutral", false],
      ["alisdayvdi osda", "neutral", false],
      ["alisdayvdi tla osda yigi", "neutral", false],
      ["nvda osda udohiyu", "neutral", false],
      ["nvda tla osda yigi", "neutral", false],
      ["atsilvsgi osda", "neutral", false],
      ["nvda tla osda yigi", "neutral", false],
      ["galitsode osda", "neutral", false],
      ["agehya alisdayvdi galitsode osda", "neutral", false],
      ["agehya alisdayvdi galitsode tla osda yigi", "neutral", false],
      ["atsilvsgi tla osda yigi", "neutral", false],
      ["osda alisdayvdi", "neutral", false],
      ["osda gawonihisdi", "neutral", false],
      ["osda atsilvsgi", "neutral", false],
      ["tla osda yigi alisdayvdi", "neutral", false],
      ["tla osda yigi atsilvsgi", "neutral", false],
      ["tla osda yigi nvda", "neutral", false],
      ["igalugi gawonihisdi", "neutral", false],
      ["igawoniha atsilvsgi", "neutral", false],
      ["igalugi etsi", "neutral", false],
      ["igalugi edoda", "neutral", false],
      ["tla yigalugi etsi", "neutral", false],
      ["tla yigawoniha etsi", "neutral", false],
      ["tla yutlvgi", "neutral", false],
      ["agehya tla yigagoga", "neutral", false],
      ["osda sunalei", "neutral", false],
      ["sunalei galitsode", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
