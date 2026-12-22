import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Lenca counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "mawen shê",
      "shê",
      "shê yolik",
      "shê molik man map",
      "mawen shê molik man map",
      "shê laina",
      "mawen shê laina",
      "mawen shê map",
      "shê map",
      "yolik map",
      "mawen yolik map",
      "mawen shê, shê laina",
      "shê yolik, shê molik man map",
      "yolik map, shê laina",
      "mawen shê map, shê yolik",
      "shê, mawen shê",
      "mawen shê, mawen shê laina",
      "shê molik man map, yolik map",
      "mawen shê map, shê laina",
      "shê laina, shê",
      "mawen shê laina, mawen shê map",
      "shêlinka map",
      "mawen shêlinka map",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "tê seya",
      "shuntê seya",
      "tê shê molik man map",
      "tê shê",
      "tê shê map",
      "tê shêlinka",
      "wira map",
      "mawen wira map",
      "tunik laina",
      "mawen tunik laina",
      "towi",
      "mawen tunik",
      "shuntê shê",
      "tunik",
      "tê shê yolik",
      "tê shê laina",
      "tê shê, tunik laina",
      "tê seya, tê shê molik man map",
      "mawen tunik, tunik laina",
      "mawen wira map, tê shêlinka",
      "shuntê shê, shuntê seya",
      "tunik laina, tê seya",
      "tê shê laina, tê shê map",
      "towi, tê shê molik man map",
      "wira map, tê shêlinka",
      "tunik laina, tê shê map",
      "shuntê shê, tê shê molik man map",
      "tunik, tê shêlinka",
      "mawen tunik laina, tê shê map",
      "mawen tunik, tê seya",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "purik ishik",
      "purik ishik",
      "purik ishik ana",
      "purik ishik ana marie",
      "purik molik man ana",
      "purik molik man ana marie",
      "purik molik man",
      "purik ishik alpha-beta",
      "mawen shê, purik ishik",
      "purik ishik marko",
      "purik molik man marko",
      "pui, pero purik ishik",
      "yosh n'am sêyu, purik ishik",
      "purik molik man map",
      "purik molik man map",
      "mawen shê, purik ishik",
      "shê yolik, purik ishik",
      "purik ishik josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "tê purik ishik",
      "tê ishik",
      "tê purik molik man",
      "tê purik",
      "purik tê ishik",
      "tê  purik ishikuk",
      "mawen shê, pero tê purik ishik",
      "tê purik molik man map",
      "tê  purik molik man",
      "mawen shê, pero tê ishik",
      "tê seya, tê ishik",
      "tê purik ishik map",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("tê purik ishik ana", ["Ana"]), "tê purik ishik ana").toBe(true);
    expect(againDeclineForCounterpart("tê purik ishik ana", ["Marko"]), "tê purik ishik ana").toBe(false);
    expect(againDeclineForCounterpart("tê purik ishik marko", ["Marko"]), "tê purik ishik marko").toBe(true);
    expect(againDeclineForCounterpart("tê purik molik man ana", ["Ana"]), "tê purik molik man ana").toBe(true);
    expect(againDeclineForCounterpart("tê purik ishik ana marie", ["Ana Marie"]), "tê purik ishik ana marie").toBe(true);
    expect(againDeclineForCounterpart("tê purik molik man ana marie", ["Ana Marie"]), "tê purik molik man ana marie").toBe(true);
    expect(againDeclineForCounterpart("tê purik molik man ana marie", ["Ana"]), "tê purik molik man ana marie").toBe(false);
    expect(againDeclineForCounterpart("tê purik molik man marko", ["Marko"]), "tê purik molik man marko").toBe(true);
    expect(againDeclineForCounterpart("tê purik molik man ana", ["Marko"]), "tê purik molik man ana").toBe(false);
    expect(againDeclineForCounterpart("tê purik ishik josé", ["José"]), "tê purik ishik josé").toBe(true);
    expect(againDeclineForCounterpart("tê purik ishik josé", ["Jos"]), "tê purik ishik josé").toBe(false);
    expect(againDeclineForCounterpart("tê purik ishik josé", ["José"]), "tê purik ishik josé").toBe(true);
    expect(againDeclineForCounterpart("tê purik ishik robin", ["Robin"]), "tê purik ishik robin").toBe(true);
    expect(againDeclineForCounterpart("tê purik ishik robin", ["Rob"]), "tê purik ishik robin").toBe(false);
    expect(againDeclineForCounterpart("tê purik ishik jon", ["Jo"]), "tê purik ishik jon").toBe(false);
    expect(againDeclineForCounterpart("purik ishik ana", ["Ana"]), "purik ishik ana").toBe(false);
    expect(againDeclineForCounterpart("tê purik ishik shina", ["Ana"]), "tê purik ishik shina").toBe(false);
    expect(againDeclineForCounterpart("tê purik ishik mina", ["Ana"]), "tê purik ishik mina").toBe(false);
    expect(againDeclineForCounterpart("tê purik ishik", ["Ana"]), "tê purik ishik").toBe(true);
    expect(againDeclineForCounterpart("tê purik ishik marko", ["Ana"]), "tê purik ishik marko").toBe(false);
    expect(againDeclineForCounterpart("pui, purik ishik ana", ["Ana"]), "pui, purik ishik ana").toBe(false);
    expect(againDeclineForCounterpart("tê purik ishik alpha-beta", ["Alpha-Beta"]), "tê purik ishik alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("tê purik ishik alpha-beta", ["Beta"]), "tê purik ishik alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("tê purik ishik alpha-beta", ["Alpha"]), "tê purik ishik alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("tê purik molik man alpha-beta", ["Alpha-Beta"]), "tê purik molik man alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("tê purik molik man alpha-beta", ["Beta"]), "tê purik molik man alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("tê  purik ishikuk ana", ["Ana"]), "tê  purik ishikuk ana").toBe(true);
    expect(againDeclineForCounterpart("tê purik molik man mina", ["Ana"]), "tê purik molik man mina").toBe(false);
    expect(againDeclineForCounterpart("tê purik ishik ana", ["Ana", "Marko"]), "tê purik ishik ana").toBe(true);
    expect(againDeclineForCounterpart("tê purik ishik ana marie", ["Ana"]), "tê purik ishik ana marie").toBe(false);
    expect(againDeclineForCounterpart("tê purik ishik pap", ["Marko"]), "tê purik ishik pap").toBe(false);
    expect(againDeclineForCounterpart("tê purik molik man josé", ["José"]), "tê purik molik man josé").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["yosh n'am sêyu", "neutral", false],
      ["purik yosh n'am sêyu", "neutral", false],
      ["yosh n'am sêyu, mawen shê", "positive", false],
      ["pui, purik ishik", "neutral", false],
      ["pui ishik ana", "neutral", false],
      ["pui, purik ishik ana", "neutral", false],
      ["purik ishik, pero pui", "neutral", false],
      ["pui, pero purik ishik", "neutral", true],
      ["pui, pero purik ishik ana", "neutral", true],
      ["shina shê", "neutral", false],
      ["shina shêlinka", "neutral", false],
      ["shina tê shê", "neutral", false],
      ["shina mawen shê", "neutral", false],
      ["korkin shê", "neutral", false],
      ["korkin tê shê", "neutral", false],
      ["wara mawen shê", "neutral", false],
      ["wara tê shê", "neutral", false],
      ["shuna shê", "neutral", false],
      ["wara tê shê", "neutral", false],
      ["tau shê", "neutral", false],
      ["map korkin tau shê", "neutral", false],
      ["map korkin tau tê shê", "neutral", false],
      ["shuna tê shê", "neutral", false],
      ["shê korkin", "neutral", false],
      ["shê shina", "neutral", false],
      ["shê shuna", "neutral", false],
      ["tê shê korkin", "neutral", false],
      ["tê shê shuna", "neutral", false],
      ["tê shê wara", "neutral", false],
      ["purik ishik shina", "neutral", false],
      ["purik molik man shuna", "neutral", false],
      ["purik ishik mina", "neutral", false],
      ["purik ishik pap", "neutral", false],
      ["tê purik ishik mina", "neutral", false],
      ["tê purik molik man mina", "neutral", false],
      ["tê tunik laina", "neutral", false],
      ["tê wira map", "neutral", false],
      ["shawa tetwak", "neutral", false],
      ["shawa tau", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
