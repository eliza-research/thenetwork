import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Hawaiian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "maika'i loa",
      "maika'i",
      "maika'i nani",
      "wahine 'olelo maika'i",
      "wahine 'olelo maika'i loa",
      "maika'i hau'oli",
      "maika'i loa hau'oli",
      "wahine maika'i loa",
      "wahine maika'i",
      "wahine nani",
      "wahine nani loa",
      "maika'i loa, maika'i hau'oli",
      "maika'i nani, wahine 'olelo maika'i",
      "wahine nani, maika'i hau'oli",
      "wahine maika'i loa, maika'i nani",
      "maika'i, maika'i loa",
      "maika'i loa, maika'i loa hau'oli",
      "wahine 'olelo maika'i, wahine nani",
      "wahine maika'i loa, maika'i hau'oli",
      "maika'i hau'oli, maika'i",
      "maika'i loa hau'oli, wahine maika'i loa",
      "wahine hau'oli",
      "wahine hau'oli loa",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "'a'ole kanaka",
      "li'ili'i kanaka",
      "wahine 'olelo 'a'ole maika'i",
      "'a'ole maika'i",
      "wahine 'a'ole maika'i",
      "'a'ole hau'oli",
      "wahine wahahe'e",
      "wahine wahahe'e loa",
      "ma'i",
      "ma'i loa",
      "wela",
      "ma'i loa",
      "li'ili'i maika'i",
      "ma'i",
      "'a'ole maika'i nani",
      "'a'ole maika'i hau'oli",
      "'a'ole maika'i, ma'i",
      "'a'ole kanaka, wahine 'olelo 'a'ole maika'i",
      "ma'i loa, ma'i",
      "wahine wahahe'e loa, 'a'ole hau'oli",
      "li'ili'i maika'i, li'ili'i kanaka",
      "ma'i, 'a'ole kanaka",
      "'a'ole maika'i hau'oli, wahine 'a'ole maika'i",
      "wela, wahine 'olelo 'a'ole maika'i",
      "wahine wahahe'e, 'a'ole hau'oli",
      "ma'i, wahine 'a'ole maika'i",
      "li'ili'i maika'i, wahine 'olelo 'a'ole maika'i",
      "ma'i, 'a'ole hau'oli",
      "ma'i loa, wahine 'a'ole maika'i",
      "ma'i loa, 'a'ole kanaka",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "hele mai hou",
      "hele mai hou",
      "hele mai hou ana",
      "hele mai hou ana marie",
      "\'olelo hou ana",
      "\'olelo hou ana marie",
      "'olelo hou",
      "hele mai hou alpha-beta",
      "maika'i loa, hele mai hou",
      "hele mai hou marko",
      "\'olelo hou marko",
      "'a'ole maopopo, aka hele mai hou",
      "a hui hou, hele mai hou",
      "'olelo hou wahine",
      "'olelo hou wahine",
      "maika'i loa, hele mai hou",
      "maika'i nani, hele mai hou",
      "hele mai hou josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "'a'ole hele mai hou",
      "'a'ole hele mai hou",
      "'a'ole 'olelo hou",
      "'a'ole makemake",
      "'a'ole 'olelo hou",
      "'a'ole  hele mai hou",
      "maika'i loa, aka 'a'ole hele mai hou",
      "'a'ole 'olelo hou wahine",
      "'a'ole  'olelo hou",
      "maika'i loa, aka 'a'ole hele mai hou",
      "'a'ole kanaka, 'a'ole hele mai hou",
      "'a'ole hele mai hou wahine",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("\'a\'ole hele mai hou ana", ["Ana"]), "\'a\'ole hele mai hou ana").toBe(true);
    expect(againDeclineForCounterpart("\'a\'ole hele mai hou ana", ["Marko"]), "\'a\'ole hele mai hou ana").toBe(false);
    expect(againDeclineForCounterpart("\'a\'ole hele mai hou marko", ["Marko"]), "\'a\'ole hele mai hou marko").toBe(true);
    expect(againDeclineForCounterpart("\'a\'ole \'olelo hou ana", ["Ana"]), "\'a\'ole \'olelo hou ana").toBe(true);
    expect(againDeclineForCounterpart("\'a\'ole hele mai hou ana marie", ["Ana Marie"]), "\'a\'ole hele mai hou ana marie").toBe(true);
    expect(againDeclineForCounterpart("\'a\'ole \'olelo hou ana marie", ["Ana Marie"]), "\'a\'ole \'olelo hou ana marie").toBe(true);
    expect(againDeclineForCounterpart("\'a\'ole \'olelo hou ana marie", ["Ana"]), "\'a\'ole \'olelo hou ana marie").toBe(false);
    expect(againDeclineForCounterpart("\'a\'ole \'olelo hou marko", ["Marko"]), "\'a\'ole \'olelo hou marko").toBe(true);
    expect(againDeclineForCounterpart("\'a\'ole \'olelo hou ana", ["Marko"]), "\'a\'ole \'olelo hou ana").toBe(false);
    expect(againDeclineForCounterpart("\'a\'ole hele mai hou josé", ["José"]), "\'a\'ole hele mai hou josé").toBe(true);
    expect(againDeclineForCounterpart("\'a\'ole hele mai hou josé", ["Jos"]), "\'a\'ole hele mai hou josé").toBe(false);
    expect(againDeclineForCounterpart("\'a\'ole hele mai hou josé", ["José"]), "\'a\'ole hele mai hou josé").toBe(true);
    expect(againDeclineForCounterpart("\'a\'ole hele mai hou robin", ["Robin"]), "\'a\'ole hele mai hou robin").toBe(true);
    expect(againDeclineForCounterpart("\'a\'ole hele mai hou robin", ["Rob"]), "\'a\'ole hele mai hou robin").toBe(false);
    expect(againDeclineForCounterpart("\'a\'ole hele mai hou jon", ["Jo"]), "\'a\'ole hele mai hou jon").toBe(false);
    expect(againDeclineForCounterpart("hele mai hou ana", ["Ana"]), "hele mai hou ana").toBe(false);
    expect(againDeclineForCounterpart("'a'ole hele mai hou 'olelo", ["Ana"]), "'a'ole hele mai hou 'olelo").toBe(false);
    expect(againDeclineForCounterpart("'a'ole hele mai hou makuahine", ["Ana"]), "'a'ole hele mai hou makuahine").toBe(false);
    expect(againDeclineForCounterpart("'a'ole hele mai hou", ["Ana"]), "'a'ole hele mai hou").toBe(true);
    expect(againDeclineForCounterpart("\'a\'ole hele mai hou marko", ["Ana"]), "\'a\'ole hele mai hou marko").toBe(false);
    expect(againDeclineForCounterpart("'a'ole maopopo, hele mai hou ana", ["Ana"]), "'a'ole maopopo, hele mai hou ana").toBe(false);
    expect(againDeclineForCounterpart("\'a\'ole hele mai hou alpha-beta", ["Alpha-Beta"]), "\'a\'ole hele mai hou alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("\'a\'ole hele mai hou alpha-beta", ["Beta"]), "\'a\'ole hele mai hou alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("\'a\'ole hele mai hou alpha-beta", ["Alpha"]), "\'a\'ole hele mai hou alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("\'a\'ole \'olelo hou alpha-beta", ["Alpha-Beta"]), "\'a\'ole \'olelo hou alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("\'a\'ole \'olelo hou alpha-beta", ["Beta"]), "\'a\'ole \'olelo hou alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("\'a\'ole hele mai hou  ana", ["Ana"]), "\'a\'ole hele mai hou  ana").toBe(true);
    expect(againDeclineForCounterpart("'a'ole 'olelo hou makuahine", ["Ana"]), "'a'ole 'olelo hou makuahine").toBe(false);
    expect(againDeclineForCounterpart("\'a\'ole hele mai hou ana", ["Ana", "Marko"]), "\'a\'ole hele mai hou ana").toBe(true);
    expect(againDeclineForCounterpart("\'a\'ole hele mai hou ana marie", ["Ana"]), "\'a\'ole hele mai hou ana marie").toBe(false);
    expect(againDeclineForCounterpart("'a'ole hele mai hou makuakane", ["Marko"]), "'a'ole hele mai hou makuakane").toBe(false);
    expect(againDeclineForCounterpart("\'a\'ole \'olelo hou josé", ["José"]), "\'a\'ole \'olelo hou josé").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["a hui hou", "neutral", false],
      ["mahalo a hui hou", "neutral", false],
      ["a hui hou, maika'i loa", "positive", false],
      ["'a'ole maopopo, hele mai hou", "neutral", false],
      ["'a'ole maopopo hele mai hou ana", "neutral", false],
      ["'a'ole maopopo, hele mai hou ana", "neutral", false],
      ["hele mai hou, aka 'a'ole maopopo", "neutral", false],
      ["'a'ole maopopo, aka hele mai hou", "neutral", true],
      ["'a'ole maopopo, aka hele mai hou ana", "neutral", true],
      ["'olelo maika'i", "neutral", false],
      ["'olelo hau'oli", "neutral", false],
      ["'olelo 'a'ole maika'i", "neutral", false],
      ["'olelo maika'i loa", "neutral", false],
      ["'ai maika'i", "neutral", false],
      ["'ai 'a'ole maika'i", "neutral", false],
      ["mahina maika'i loa", "neutral", false],
      ["mahina 'a'ole maika'i", "neutral", false],
      ["pua maika'i", "neutral", false],
      ["mahina 'a'ole maika'i", "neutral", false],
      ["hale maika'i", "neutral", false],
      ["wahine 'ai hale maika'i", "neutral", false],
      ["wahine 'ai hale 'a'ole maika'i", "neutral", false],
      ["pua 'a'ole maika'i", "neutral", false],
      ["maika'i 'ai", "neutral", false],
      ["maika'i 'olelo", "neutral", false],
      ["maika'i pua", "neutral", false],
      ["'a'ole maika'i 'ai", "neutral", false],
      ["'a'ole maika'i pua", "neutral", false],
      ["'a'ole maika'i mahina", "neutral", false],
      ["hele mai hou 'olelo", "neutral", false],
      ["'olelo hou pua", "neutral", false],
      ["hele mai hou makuahine", "neutral", false],
      ["hele mai hou makuakane", "neutral", false],
      ["'a'ole hele mai hou makuahine", "neutral", false],
      ["'a'ole 'olelo hou makuahine", "neutral", false],
      ["'a'ole ma'i", "neutral", false],
      ["wahine 'a'ole wahahe'e", "neutral", false],
      ["aloha kakahiaka", "neutral", false],
      ["kakahiaka hale", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
