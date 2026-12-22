import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Aymara counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "wali sumawa", "sumawa",
      "jikisiña wali sumawa",
      "kusisitha",
      "wali kusisitha",
      "suma jikisipxta",
      "wali jikisipxta",
      "parlañ jasakiwa",
      "jasaki parlaña",
      "larusipxta",
      "wali larusipxta",
      "jupa wali sumawa", "jupa sumawa",
      "jupa kusisita",
      "wali sumawa, wali kusisitha",
      "suma jikisipxta, parlañ jasakiwa",
      "kusisitha, larusipxta",
      "jupa wali sumawa, suma jikisipxta",
      "sumawa, kusisitha",
      "jikisiña wali sumawa, larusipxta",
      "parlañ jasakiwa, wali kusisitha",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "janiw kunsa mayakiti",
      "pisi maya",
      "janiw chuyma mayakiti",
      "janiw walikiti",
      "janiw nayatakikiti",
      "janiw kusisikti",
      "jupa qhuruwa",
      "jupa qhuru arsuwa", "parlañ ch'amawa",
      "llakisitha",
      "p'inqasitha",
      "kusisiñ janiw utjkiti", "ukhamakiwa",
      "janiw sumakiti",
      "janiw walikiti, p'inqasitha",
      "janiw chuyma mayakiti, janiw kunsa mayakiti",
      "kusisiñ janiw utjkiti, p'inqasitha",
      "jupa qhuruwa, janiw kusisikti",
      "ukhamakiwa, pisi maya",
      "parlañ ch'amawa, janiw chuyma mayakiti",
      "janiw sumakiti, llakisitha",
      "janiw walikiti, janiw kusisikti",
      "p'inqasitha, janiw kunsa mayakiti",
      "jupa qhuru arsuwa, janiw kusisikti",
      "parlañ ch'amawa, janiw nayatakikiti",
      "ukhamakiwa, janiw kunsa mayakiti",
      "janiw sumakiti, janiw kusisikti",
      "llakisitha, janiw nayatakikiti",
      "kusisiñ janiw utjkiti, janiw chuyma mayakiti",
      "janiw walikiti, parlañ ch'amawa",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "wasitata jikisiñ muntha",
      "wasitata uñjañ muntha",
      "anaru wasitata uñjañ muntha",
      "anampi wasitata jikisiñ muntha",
      "ana mariempi wasitata jikisiñ muntha",
      "ana marieru wasitata uñjañ muntha",
      "wasitata parlañ muntha",
      "anampi wasitata parlañ muntha",
      "alpha-betampi wasitata jikisiñ muntha",
      "wali sumawa, wasitata uñjañ muntha",
      "markompi wasitata jikisiñ muntha",
      "markoru wasitata uñjañ muntha",
      "janiw yatikti, piru wasitata jikisiñ muntha",
      "yuspagara, wasitata jikisiñ muntha",
      "anampi wasitata jikisiñ muntha qharuru",
      "yaqha jikisiñ muntha",
      "kusisitha, wasitata jikisiñ muntha",
      "suma jikisipxta, wasitata uñjañ muntha",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "wasitata jikisiñ janiw munkti",
      "wasitata uñjañ janiw munkti",
      "wasitata parlañ janiw munkti",
      "maya kutiki", "yaqha jikisiñ janiw munkti",
      "wasitata  jikisiñ janiw munkti",
      "wali sumawa, piru wasitata uñjañ janiw munkti",
      "wasitata uñjañ janiw munkti qharuru",
      "wasitata  parlañ janiw munkti",
      "wali sumawa, piru wasitata jikisiñ janiw munkti",
      "janiw kunsa mayakiti, wasitata uñjañ janiw munkti",
      "wasitata jikisiñ janiw munkti qharuru",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("anampi wasitata jikisiñ janiw munkti", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("anampi wasitata jikisiñ janiw munkti", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("markompi wasitata jikisiñ janiw munkti", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("anaru wasitata uñjañ janiw munkti", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana mariempi wasitata jikisiñ janiw munkti", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ana marieru wasitata uñjañ janiw munkti", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ana marieru wasitata uñjañ janiw munkti", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("anampi wasitata parlañ janiw munkti", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("anampi wasitata parlañ janiw munkti", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("josémpi wasitata jikisiñ janiw munkti", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("josémpi wasitata jikisiñ janiw munkti", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("jose\u0301mpi wasitata jikisiñ janiw munkti", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("robinmpi wasitata jikisiñ janiw munkti", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("robinmpi wasitata jikisiñ janiw munkti", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("jonmpi wasitata jikisiñ janiw munkti", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("anampi wasitata jikisiñ muntha", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("cineru wasitata uñjañ janiw munkti", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("jilajampi wasitata jikisiñ janiw munkti", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("wasitata jikisiñ janiw munkti", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("markompi wasitata jikisiñ janiw munkti", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("janiw yatikti, anampi wasitata jikisiñ muntha", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-betampi wasitata jikisiñ janiw munkti", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-betampi wasitata jikisiñ janiw munkti", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-betampi wasitata jikisiñ janiw munkti", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-betaru wasitata uñjañ janiw munkti", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-betaru wasitata uñjañ janiw munkti", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("anampi  wasitata jikisiñ janiw munkti", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("kullakajampi wasitata parlañ janiw munkti", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("anampi wasitata jikisiñ janiw munkti", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ana mariempi wasitata jikisiñ janiw munkti", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("jilajampi wasitata jikisiñ janiw munkti", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("anampi wasitata jikisiñ janiw munkti qharuru", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["yuspagara", "neutral", false],
      ["yuspagara wasitata", "neutral", false],
      ["wasitata yuspagara", "neutral", false],
      ["yuspagara, wali sumawa", "positive", false],
      ["janiw yatikti, wasitata jikisiñ muntha", "neutral", false],
      ["inasa wasitata uñjañ muntha", "neutral", false],
      ["janiw yatikti, anampi wasitata jikisiñ muntha", "neutral", false],
      ["wasitata jikisiñ muntha, piru janiw yatikti", "neutral", false],
      ["janiw yatikti, piru wasitata jikisiñ muntha", "neutral", true],
      ["janiw yatikti, piru anampi wasitata jikisiñ muntha", "neutral", true],
      ["cine wali sumawa", "neutral", false],
      ["cine janiw walikiti", "neutral", false],
      ["cine janiw sumakiti", "neutral", false],
      ["kafe sumawa", "neutral", false],
      ["kafe janiw walikiti", "neutral", false],
      ["manq'a wali sumawa", "neutral", false],
      ["manq'a janiw walikiti", "neutral", false],
      ["q'uchu sumawa", "neutral", false],
      ["jallu janiw walikiti", "neutral", false],
      ["thaya janiw walikiti", "neutral", false],
      ["uta wali sumawa", "neutral", false],
      ["irnaqiri sumawa", "neutral", false],
      ["irnaqiri qhuruwa", "neutral", false],
      ["q'uchu janiw sumakiti", "neutral", false],
      ["kafe muntha", "neutral", false],
      ["kafe janiw munkti", "neutral", false],
      ["cine muntha", "neutral", false],
      ["q'uchu muntha", "neutral", false],
      ["cine janiw munkti", "neutral", false],
      ["manq'a janiw munkti", "neutral", false],
      ["cineru wasitata uñjañ muntha", "neutral", false],
      ["q'uchumpi wasitata parlañ muntha", "neutral", false],
      ["jilajampi wasitata jikisiñ muntha", "neutral", false],
      ["kullakajampi wasitata jikisiñ muntha", "neutral", false],
      ["jilajampi wasitata jikisiñ janiw munkti", "neutral", false],
      ["kullakajampi wasitata parlañ janiw munkti", "neutral", false],
      ["janiw llakisikti", "neutral", false],
      ["jupa janiw qhurukiti", "neutral", false],
      ["janiw p'inqasikti", "neutral", false],
      ["janiw ch'amakiti", "neutral", false],
      ["karisitha", "neutral", false],
      ["awtitha", "neutral", false],
      ["qharuru irnaqä", "neutral", false],
      ["qharuru sarä", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
