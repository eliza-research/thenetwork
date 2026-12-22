import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Miskito counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "yamni pali",
      "yamni",
      "yamni pain",
      "mairin wal aisaia yamni",
      "mairin wal aisaia yamni pali",
      "yamni sa",
      "yamni sa pali",
      "mairin yamni pali",
      "mairin yamni",
      "mairin pain",
      "mairin pain pali",
      "yamni pali, yamni sa",
      "yamni pain, mairin wal aisaia yamni",
      "mairin pain, yamni sa",
      "mairin yamni pali, yamni pain",
      "yamni, yamni pali",
      "yamni pali, yamni sa pali",
      "mairin wal aisaia yamni, mairin pain",
      "mairin yamni pali, yamni sa",
      "yamni sa, yamni",
      "yamni sa pali, mairin yamni pali",
      "mairin lilia",
      "mairin lilia pali",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "waitna apia",
      "waitna sirpi",
      "mairin wal aisaia yamni apia",
      "yamni apia",
      "mairin yamni apia",
      "lilia apia",
      "mairin saura",
      "mairin saura pali",
      "latwan sa",
      "latwan sa pali",
      "swapan",
      "latwan pali",
      "yamni sirpi",
      "latwan",
      "yamni pain apia",
      "yamni sa apia",
      "yamni apia, latwan sa",
      "waitna apia, mairin wal aisaia yamni apia",
      "latwan pali, latwan sa",
      "mairin saura pali, lilia apia",
      "yamni sirpi, waitna sirpi",
      "latwan sa, waitna apia",
      "yamni sa apia, mairin yamni apia",
      "swapan, mairin wal aisaia yamni apia",
      "mairin saura, lilia apia",
      "latwan sa, mairin yamni apia",
      "yamni sirpi, mairin wal aisaia yamni apia",
      "latwan, lilia apia",
      "latwan sa pali, mairin yamni apia",
      "latwan pali, waitna apia",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "kli kaikaia",
      "kli kaikaia",
      "ana kli kaikaia",
      "ana marie kli kaikaia",
      "ana wal kli aisaia",
      "ana marie wal kli aisaia",
      "kli aisaia",
      "alpha-beta kli kaikaia",
      "yamni pali, kli kaikaia",
      "marko kli kaikaia",
      "marko wal kli aisaia",
      "ban kra, bara kli kaikaia",
      "tingki, kli kaikaia",
      "mairin wal kli aisaia",
      "mairin wal kli aisaia",
      "yamni pali, kli kaikaia",
      "yamni pain, kli kaikaia",
      "josé kli kaikaia",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "kli kaikaia apia",
      "kaikaia apia",
      "kli aisaia apia",
      "kli apia",
      "kaikaia kli apia",
      "kli  kaikaia apia",
      "yamni pali, bara kli kaikaia apia",
      "mairin wal kli aisaia apia",
      "kli  aisaia apia",
      "yamni pali, bara kaikaia apia",
      "waitna apia, kaikaia apia",
      "mairin kli kaikaia apia",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana kli kaikaia apia", ["Ana"]), "ana kli kaikaia apia").toBe(true);
    expect(againDeclineForCounterpart("ana kli kaikaia apia", ["Marko"]), "ana kli kaikaia apia").toBe(false);
    expect(againDeclineForCounterpart("marko kli kaikaia apia", ["Marko"]), "marko kli kaikaia apia").toBe(true);
    expect(againDeclineForCounterpart("ana wal kli aisaia apia", ["Ana"]), "ana wal kli aisaia apia").toBe(true);
    expect(againDeclineForCounterpart("ana marie kli kaikaia apia", ["Ana Marie"]), "ana marie kli kaikaia apia").toBe(true);
    expect(againDeclineForCounterpart("ana marie wal kli aisaia apia", ["Ana Marie"]), "ana marie wal kli aisaia apia").toBe(true);
    expect(againDeclineForCounterpart("ana marie wal kli aisaia apia", ["Ana"]), "ana marie wal kli aisaia apia").toBe(false);
    expect(againDeclineForCounterpart("marko wal kli aisaia apia", ["Marko"]), "marko wal kli aisaia apia").toBe(true);
    expect(againDeclineForCounterpart("ana wal kli aisaia apia", ["Marko"]), "ana wal kli aisaia apia").toBe(false);
    expect(againDeclineForCounterpart("josé kli kaikaia apia", ["José"]), "josé kli kaikaia apia").toBe(true);
    expect(againDeclineForCounterpart("josé kli kaikaia apia", ["Jos"]), "josé kli kaikaia apia").toBe(false);
    expect(againDeclineForCounterpart("josé kli kaikaia apia", ["José"]), "josé kli kaikaia apia").toBe(true);
    expect(againDeclineForCounterpart("robin kli kaikaia apia", ["Robin"]), "robin kli kaikaia apia").toBe(true);
    expect(againDeclineForCounterpart("robin kli kaikaia apia", ["Rob"]), "robin kli kaikaia apia").toBe(false);
    expect(againDeclineForCounterpart("jon kli kaikaia apia", ["Jo"]), "jon kli kaikaia apia").toBe(false);
    expect(againDeclineForCounterpart("ana kli kaikaia", ["Ana"]), "ana kli kaikaia").toBe(false);
    expect(againDeclineForCounterpart("ulbaia kli kaikaia apia", ["Ana"]), "ulbaia kli kaikaia apia").toBe(false);
    expect(againDeclineForCounterpart("yaptiki kli kaikaia apia", ["Ana"]), "yaptiki kli kaikaia apia").toBe(false);
    expect(againDeclineForCounterpart("kli kaikaia apia", ["Ana"]), "kli kaikaia apia").toBe(true);
    expect(againDeclineForCounterpart("marko kli kaikaia apia", ["Ana"]), "marko kli kaikaia apia").toBe(false);
    expect(againDeclineForCounterpart("ban kra, ana kli kaikaia", ["Ana"]), "ban kra, ana kli kaikaia").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta kli kaikaia apia", ["Alpha-Beta"]), "alpha-beta kli kaikaia apia").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta kli kaikaia apia", ["Beta"]), "alpha-beta kli kaikaia apia").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta kli kaikaia apia", ["Alpha"]), "alpha-beta kli kaikaia apia").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta wal kli aisaia apia", ["Alpha-Beta"]), "alpha-beta wal kli aisaia apia").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta wal kli aisaia apia", ["Beta"]), "alpha-beta wal kli aisaia apia").toBe(false);
    expect(againDeclineForCounterpart("ana  kli kaikaia apia", ["Ana"]), "ana  kli kaikaia apia").toBe(true);
    expect(againDeclineForCounterpart("yaptiki wal kli aisaia apia", ["Ana"]), "yaptiki wal kli aisaia apia").toBe(false);
    expect(againDeclineForCounterpart("ana kli kaikaia apia", ["Ana", "Marko"]), "ana kli kaikaia apia").toBe(true);
    expect(againDeclineForCounterpart("ana marie kli kaikaia apia", ["Ana"]), "ana marie kli kaikaia apia").toBe(false);
    expect(againDeclineForCounterpart("aisiki kli kaikaia apia", ["Marko"]), "aisiki kli kaikaia apia").toBe(false);
    expect(againDeclineForCounterpart("josé wal kli aisaia apia", ["José"]), "josé wal kli aisaia apia").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["tingki", "neutral", false],
      ["kli tingki", "neutral", false],
      ["tingki, yamni pali", "positive", false],
      ["ban kra, kli kaikaia", "neutral", false],
      ["ban kra ana kli kaikaia", "neutral", false],
      ["ban kra, ana kli kaikaia", "neutral", false],
      ["kli kaikaia, bara ban kra", "neutral", false],
      ["ban kra, bara kli kaikaia", "neutral", true],
      ["ban kra, bara ana kli kaikaia", "neutral", true],
      ["ulbaia yamni", "neutral", false],
      ["ulbaia lilia", "neutral", false],
      ["ulbaia yamni apia", "neutral", false],
      ["ulbaia yamni pali", "neutral", false],
      ["plun yamni", "neutral", false],
      ["plun yamni apia", "neutral", false],
      ["kabu yamni pali", "neutral", false],
      ["kabu yamni apia", "neutral", false],
      ["tangni yamni", "neutral", false],
      ["kabu yamni apia", "neutral", false],
      ["utla yamni", "neutral", false],
      ["mairin plun utla yamni", "neutral", false],
      ["mairin plun utla yamni apia", "neutral", false],
      ["tangni yamni apia", "neutral", false],
      ["yamni plun", "neutral", false],
      ["yamni ulbaia", "neutral", false],
      ["yamni tangni", "neutral", false],
      ["yamni apia plun", "neutral", false],
      ["yamni apia tangni", "neutral", false],
      ["yamni apia kabu", "neutral", false],
      ["ulbaia kli kaikaia", "neutral", false],
      ["tangni wal kli aisaia", "neutral", false],
      ["yaptiki kli kaikaia", "neutral", false],
      ["aisiki kli kaikaia", "neutral", false],
      ["yaptiki kli kaikaia apia", "neutral", false],
      ["yaptiki wal kli aisaia apia", "neutral", false],
      ["latwan sa apia", "neutral", false],
      ["mairin saura apia", "neutral", false],
      ["kakna wark", "neutral", false],
      ["kakna utla", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
