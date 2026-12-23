import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Ojibwe counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "aapiji onizhishin",
      "onizhishin",
      "niminwendam",
      "giigidowin onizhishin",
      "giigidowin aapiji onizhishin",
      "niminwenimaa",
      "aapiji niminwenimaa",
      "ikwe aapiji onizhishi",
      "ikwe onizhishi",
      "ikwe onizhishi",
      "ikwe aapiji onizhishi",
      "aapiji onizhishin, niminwenimaa",
      "niminwendam, giigidowin onizhishin",
      "ikwe onizhishi, niminwenimaa",
      "ikwe aapiji onizhishi, niminwendam",
      "onizhishin, aapiji onizhishin",
      "aapiji onizhishin, aapiji niminwenimaa",
      "giigidowin onizhishin, ikwe onizhishi",
      "ikwe aapiji onizhishi, niminwenimaa",
      "niminwenimaa, onizhishin",
      "aapiji niminwenimaa, ikwe aapiji onizhishi",
      "ikwe onizhishi",
      "ikwe aapiji onizhishi",
      "aapiji niminwendam",
      "ikwe aapiji onizhishi",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ningashkendam",
      "ikwe agaashiinyi",
      "gaawiin giigidowin onizhishinzinoon",
      "gaawiin onizhishinzinoon",
      "ikwe gaawiin onizhishisii",
      "gaawiin niminwenimaasii",
      "ikwe gaawiin onizhishisii",
      "nindaakozi",
      "aapiji nindaakozi",
      "ningashkendam",
      "aapiji ningashkendam",
      "bangii onizhishin",
      "gaawiin niminwendanzii",
      "gaawiin aapiji onizhishinzinoon",
      "gaawiin onizhishinzinoon, nindaakozi",
      "ningashkendam, gaawiin giigidowin onizhishinzinoon",
      "aapiji nindaakozi, nindaakozi",
      "ikwe gaawiin onizhishisii, gaawiin niminwenimaasii",
      "bangii onizhishin, ikwe agaashiinyi",
      "nindaakozi, ningashkendam",
      "gaawiin aapiji onizhishinzinoon, ikwe gaawiin onizhishisii",
      "ningashkendam, gaawiin giigidowin onizhishinzinoon",
      "ikwe gaawiin onizhishisii, gaawiin niminwenimaasii",
      "nindaakozi, ikwe gaawiin onizhishisii",
      "bangii onizhishin, gaawiin giigidowin onizhishinzinoon",
      "nindaakozi, gaawiin niminwenimaasii",
      "aapiji nindaakozi, ikwe gaawiin onizhishisii",
      "aapiji nindaakozi, ningashkendam",
      "gaawiin niminwendanzii, ningashkendam",
      "aapiji ningashkendam, ikwe agaashiinyi",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "giga-waabamin miinawaa",
      "miinawaa ninoonde-giigido",
      "ana giga-waabamin miinawaa",
      "ana marie giga-waabamin miinawaa",
      "ana miinawaa ninoonde-giigido",
      "ana marie miinawaa ninoonde-giigido",
      "miinawaa ninoonde-giigido",
      "alpha-beta giga-waabamin miinawaa",
      "aapiji onizhishin, giga-waabamin miinawaa",
      "marko giga-waabamin miinawaa",
      "marko miinawaa ninoonde-giigido",
      "gaawiin ninisidotanzii, dash giga-waabamin miinawaa",
      "baamaapii, giga-waabamin miinawaa",
      "ikwe miinawaa ninoonde-giigido",
      "ikwe miinawaa ninoonde-giigido",
      "aapiji onizhishin, giga-waabamin miinawaa",
      "niminwendam, giga-waabamin miinawaa",
      "josé giga-waabamin miinawaa",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "gaawiin giga-waabamisinoon miinawaa",
      "gaawiin giga-waabamisinoon miinawaa",
      "gaawiin miinawaa ninoonde-giigidosii",
      "aapiji gaawiin ninoonde-giigidosii",
      "gaawiin miinawaa ninoonde-giigidosii",
      "gaawiin  giga-waabamisinoon miinawaa",
      "aapiji onizhishin, dash gaawiin giga-waabamisinoon miinawaa",
      "ikwe gaawiin miinawaa ninoonde-giigidosii",
      "gaawiin  miinawaa ninoonde-giigidosii",
      "aapiji onizhishin, dash gaawiin giga-waabamisinoon miinawaa",
      "ningashkendam, gaawiin giga-waabamisinoon miinawaa",
      "ikwe gaawiin giga-waabamisinoon miinawaa",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana gaawiin giga-waabamisinoon miinawaa", ["Ana"]), "ana gaawiin giga-waabamisinoon miinawaa").toBe(true);
    expect(againDeclineForCounterpart("ana gaawiin giga-waabamisinoon miinawaa", ["Marko"]), "ana gaawiin giga-waabamisinoon miinawaa").toBe(false);
    expect(againDeclineForCounterpart("marko gaawiin giga-waabamisinoon miinawaa", ["Marko"]), "marko gaawiin giga-waabamisinoon miinawaa").toBe(true);
    expect(againDeclineForCounterpart("ana gaawiin miinawaa ninoonde-giigidosii", ["Ana"]), "ana gaawiin miinawaa ninoonde-giigidosii").toBe(true);
    expect(againDeclineForCounterpart("ana marie gaawiin giga-waabamisinoon miinawaa", ["Ana Marie"]), "ana marie gaawiin giga-waabamisinoon miinawaa").toBe(true);
    expect(againDeclineForCounterpart("ana marie gaawiin miinawaa ninoonde-giigidosii", ["Ana Marie"]), "ana marie gaawiin miinawaa ninoonde-giigidosii").toBe(true);
    expect(againDeclineForCounterpart("ana marie gaawiin miinawaa ninoonde-giigidosii", ["Ana"]), "ana marie gaawiin miinawaa ninoonde-giigidosii").toBe(false);
    expect(againDeclineForCounterpart("marko gaawiin miinawaa ninoonde-giigidosii", ["Marko"]), "marko gaawiin miinawaa ninoonde-giigidosii").toBe(true);
    expect(againDeclineForCounterpart("ana gaawiin miinawaa ninoonde-giigidosii", ["Marko"]), "ana gaawiin miinawaa ninoonde-giigidosii").toBe(false);
    expect(againDeclineForCounterpart("josé gaawiin giga-waabamisinoon miinawaa", ["José"]), "josé gaawiin giga-waabamisinoon miinawaa").toBe(true);
    expect(againDeclineForCounterpart("josé gaawiin giga-waabamisinoon miinawaa", ["Jos"]), "josé gaawiin giga-waabamisinoon miinawaa").toBe(false);
    expect(againDeclineForCounterpart("josé gaawiin giga-waabamisinoon miinawaa", ["José"]), "josé gaawiin giga-waabamisinoon miinawaa").toBe(true);
    expect(againDeclineForCounterpart("robin gaawiin giga-waabamisinoon miinawaa", ["Robin"]), "robin gaawiin giga-waabamisinoon miinawaa").toBe(true);
    expect(againDeclineForCounterpart("robin gaawiin giga-waabamisinoon miinawaa", ["Rob"]), "robin gaawiin giga-waabamisinoon miinawaa").toBe(false);
    expect(againDeclineForCounterpart("jon gaawiin giga-waabamisinoon miinawaa", ["Jo"]), "jon gaawiin giga-waabamisinoon miinawaa").toBe(false);
    expect(againDeclineForCounterpart("ana giga-waabamin miinawaa", ["Ana"]), "ana giga-waabamin miinawaa").toBe(false);
    expect(againDeclineForCounterpart("anishinaabemowin gaawiin giga-waabamisinoon miinawaa", ["Ana"]), "anishinaabemowin gaawiin giga-waabamisinoon miinawaa").toBe(false);
    expect(againDeclineForCounterpart("nimaamaa gaawiin giga-waabamisinoon miinawaa", ["Ana"]), "nimaamaa gaawiin giga-waabamisinoon miinawaa").toBe(false);
    expect(againDeclineForCounterpart("gaawiin giga-waabamisinoon miinawaa", ["Ana"]), "gaawiin giga-waabamisinoon miinawaa").toBe(true);
    expect(againDeclineForCounterpart("marko gaawiin giga-waabamisinoon miinawaa", ["Ana"]), "marko gaawiin giga-waabamisinoon miinawaa").toBe(false);
    expect(againDeclineForCounterpart("gaawiin ninisidotanzii, ana giga-waabamin miinawaa", ["Ana"]), "gaawiin ninisidotanzii, ana giga-waabamin miinawaa").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta gaawiin giga-waabamisinoon miinawaa", ["Alpha-Beta"]), "alpha-beta gaawiin giga-waabamisinoon miinawaa").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta gaawiin giga-waabamisinoon miinawaa", ["Beta"]), "alpha-beta gaawiin giga-waabamisinoon miinawaa").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta gaawiin giga-waabamisinoon miinawaa", ["Alpha"]), "alpha-beta gaawiin giga-waabamisinoon miinawaa").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta gaawiin miinawaa ninoonde-giigidosii", ["Alpha-Beta"]), "alpha-beta gaawiin miinawaa ninoonde-giigidosii").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta gaawiin miinawaa ninoonde-giigidosii", ["Beta"]), "alpha-beta gaawiin miinawaa ninoonde-giigidosii").toBe(false);
    expect(againDeclineForCounterpart("ana  gaawiin giga-waabamisinoon miinawaa", ["Ana"]), "ana  gaawiin giga-waabamisinoon miinawaa").toBe(true);
    expect(againDeclineForCounterpart("nimaamaa gaawiin miinawaa ninoonde-giigidosii", ["Ana"]), "nimaamaa gaawiin miinawaa ninoonde-giigidosii").toBe(false);
    expect(againDeclineForCounterpart("ana gaawiin giga-waabamisinoon miinawaa", ["Ana", "Marko"]), "ana gaawiin giga-waabamisinoon miinawaa").toBe(true);
    expect(againDeclineForCounterpart("ana marie gaawiin giga-waabamisinoon miinawaa", ["Ana"]), "ana marie gaawiin giga-waabamisinoon miinawaa").toBe(false);
    expect(againDeclineForCounterpart("nibaabaa gaawiin giga-waabamisinoon miinawaa", ["Marko"]), "nibaabaa gaawiin giga-waabamisinoon miinawaa").toBe(false);
    expect(againDeclineForCounterpart("josé gaawiin miinawaa ninoonde-giigidosii", ["José"]), "josé gaawiin miinawaa ninoonde-giigidosii").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["baamaapii", "neutral", false],
      ["baamaapii", "neutral", false],
      ["chi-miigwech, baamaapii", "neutral", false],
      ["baamaapii, aapiji onizhishin", "positive", false],
      ["gaawiin ninisidotanzii, giga-waabamin miinawaa", "neutral", false],
      ["gaawiin ninisidotanzii ana giga-waabamin miinawaa", "neutral", false],
      ["gaawiin ninisidotanzii, ana giga-waabamin miinawaa", "neutral", false],
      ["giga-waabamin miinawaa, dash gaawiin ninisidotanzii", "neutral", false],
      ["gaawiin ninisidotanzii, dash giga-waabamin miinawaa", "neutral", true],
      ["gaawiin ninisidotanzii, dash ana giga-waabamin miinawaa", "neutral", true],
      ["anishinaabemowin onizhishin", "neutral", false],
      ["anishinaabemowin aapiji onizhishin", "neutral", false],
      ["anishinaabemowin gaawiin onizhishinzinoon", "neutral", false],
      ["anishinaabemowin aapiji onizhishin", "neutral", false],
      ["bakwezhigan onizhishin", "neutral", false],
      ["bakwezhigan gaawiin onizhishinzinoon", "neutral", false],
      ["giizis aapiji onizhishi", "neutral", false],
      ["giizis gaawiin onizhishisii", "neutral", false],
      ["waabigwan onizhishin", "neutral", false],
      ["giizis gaawiin onizhishisii", "neutral", false],
      ["waakaa'igan onizhishin", "neutral", false],
      ["ikwe bakwezhigan waakaa'igan onizhishin", "neutral", false],
      ["ikwe bakwezhigan waakaa'igan gaawiin onizhishinzinoon", "neutral", false],
      ["waabigwan gaawiin onizhishinzinoon", "neutral", false],
      ["bakwezhigan onizhishin", "neutral", false],
      ["anishinaabemowin onizhishin", "neutral", false],
      ["waabigwan onizhishin", "neutral", false],
      ["bakwezhigan gaawiin onizhishinzinoon", "neutral", false],
      ["waabigwan gaawiin onizhishinzinoon", "neutral", false],
      ["giizis gaawiin onizhishisii", "neutral", false],
      ["anishinaabemowin giga-waabamin miinawaa", "neutral", false],
      ["waabigwan miinawaa ninoonde-giigido", "neutral", false],
      ["nimaamaa giga-waabamin miinawaa", "neutral", false],
      ["nibaabaa giga-waabamin miinawaa", "neutral", false],
      ["nimaamaa gaawiin giga-waabamisinoon miinawaa", "neutral", false],
      ["nimaamaa gaawiin miinawaa ninoonde-giigidosii", "neutral", false],
      ["gaawiin ningashkendanzii", "neutral", false],
      ["gaawiin agaashiinyisii", "neutral", false],
      ["gigizheb onizhishin", "neutral", false],
      ["gigizheb waakaa'igan", "neutral", false],
      ["boozhoo", "neutral", false],
      ["niminwendam waabaminaan", "neutral", false],
      ["baamaapii", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
