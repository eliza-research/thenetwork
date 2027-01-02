import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Maori counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "tino pai",
      "pai",
      "pai ataahua",
      "wahine korero pai",
      "wahine korero tino pai",
      "pai harikoa",
      "tino pai harikoa",
      "wahine tino pai",
      "wahine pai",
      "wahine ataahua",
      "wahine tino ataahua",
      "tino pai, pai harikoa",
      "pai ataahua, wahine korero pai",
      "wahine ataahua, pai harikoa",
      "wahine tino pai, pai ataahua",
      "pai, tino pai",
      "tino pai, tino pai harikoa",
      "wahine korero pai, wahine ataahua",
      "wahine tino pai, pai harikoa",
      "pai harikoa, pai",
      "tino pai harikoa, wahine tino pai",
      "wahine harikoa",
      "wahine tino harikoa",
      "pai rawa",
      "wahine pai rawa",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "kaore he tangata",
      "tangata iti",
      "wahine korero kino",
      "ehara i te pai",
      "ehara te wahine i te pai",
      "ehara i te harikoa",
      "wahine teka",
      "wahine tino teka",
      "mauiui",
      "tino mauiui",
      "wera",
      "tino mauiui",
      "pai iti",
      "mauiui",
      "ehara i te pai ataahua",
      "ehara i te pai harikoa",
      "ehara i te pai, mauiui",
      "kaore he tangata, wahine korero kino",
      "tino mauiui, mauiui",
      "wahine tino teka, ehara i te harikoa",
      "pai iti, tangata iti",
      "mauiui, kaore he tangata",
      "ehara i te pai harikoa, ehara te wahine i te pai",
      "wera, wahine korero kino",
      "wahine teka, ehara i te harikoa",
      "mauiui, ehara te wahine i te pai",
      "pai iti, wahine korero kino",
      "mauiui, ehara i te harikoa",
      "tino mauiui, ehara te wahine i te pai",
      "tino mauiui, kaore he tangata",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "ka haere mai ano",
      "ka haere mai ano",
      "ka haere mai ano a ana",
      "ka haere mai ano a ana marie",
      "ka korero ano a ana",
      "ka korero ano a ana marie",
      "ka korero ano",
      "ka haere mai ano a alpha-beta",
      "tino pai, ka haere mai ano",
      "ka haere mai ano a marko",
      "ka korero ano a marko",
      "kaore au e marama, engari ka haere mai ano",
      "ka kite ano, ka haere mai ano",
      "ka korero ano te wahine",
      "ka korero ano te wahine",
      "tino pai, ka haere mai ano",
      "pai ataahua, ka haere mai ano",
      "ka haere mai ano a josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "kaore e haere mai ano",
      "kaore e haere mai ano",
      "kaore e korero ano",
      "kaore au e hiahia",
      "kaore e korero ano",
      "kaore  e haere mai ano",
      "tino pai, engari kaore e haere mai ano",
      "kaore te wahine e korero ano",
      "kaore  e korero ano",
      "tino pai, engari kaore e haere mai ano",
      "kaore he tangata, kaore e haere mai ano",
      "kaore te wahine e haere mai ano",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("kaore a ana e haere mai ano", ["Ana"]), "kaore a ana e haere mai ano").toBe(true);
    expect(againDeclineForCounterpart("kaore a ana e haere mai ano", ["Marko"]), "kaore a ana e haere mai ano").toBe(false);
    expect(againDeclineForCounterpart("kaore a marko e haere mai ano", ["Marko"]), "kaore a marko e haere mai ano").toBe(true);
    expect(againDeclineForCounterpart("kaore a ana e korero ano", ["Ana"]), "kaore a ana e korero ano").toBe(true);
    expect(againDeclineForCounterpart("kaore a ana marie e haere mai ano", ["Ana Marie"]), "kaore a ana marie e haere mai ano").toBe(true);
    expect(againDeclineForCounterpart("kaore a ana marie e korero ano", ["Ana Marie"]), "kaore a ana marie e korero ano").toBe(true);
    expect(againDeclineForCounterpart("kaore a ana marie e korero ano", ["Ana"]), "kaore a ana marie e korero ano").toBe(false);
    expect(againDeclineForCounterpart("kaore a marko e korero ano", ["Marko"]), "kaore a marko e korero ano").toBe(true);
    expect(againDeclineForCounterpart("kaore a ana e korero ano", ["Marko"]), "kaore a ana e korero ano").toBe(false);
    expect(againDeclineForCounterpart("kaore a josé e haere mai ano", ["José"]), "kaore a josé e haere mai ano").toBe(true);
    expect(againDeclineForCounterpart("kaore a josé e haere mai ano", ["Jos"]), "kaore a josé e haere mai ano").toBe(false);
    expect(againDeclineForCounterpart("kaore a josé e haere mai ano", ["José"]), "kaore a josé e haere mai ano").toBe(true);
    expect(againDeclineForCounterpart("kaore a robin e haere mai ano", ["Robin"]), "kaore a robin e haere mai ano").toBe(true);
    expect(againDeclineForCounterpart("kaore a robin e haere mai ano", ["Rob"]), "kaore a robin e haere mai ano").toBe(false);
    expect(againDeclineForCounterpart("kaore a jon e haere mai ano", ["Jo"]), "kaore a jon e haere mai ano").toBe(false);
    expect(againDeclineForCounterpart("ka haere mai ano a ana", ["Ana"]), "ka haere mai ano a ana").toBe(false);
    expect(againDeclineForCounterpart("kao ka haere mai ano te reo", ["Ana"]), "kao ka haere mai ano te reo").toBe(false);
    expect(againDeclineForCounterpart("kaore te whaea e haere mai ano", ["Ana"]), "kaore te whaea e haere mai ano").toBe(false);
    expect(againDeclineForCounterpart("kaore e haere mai ano", ["Ana"]), "kaore e haere mai ano").toBe(true);
    expect(againDeclineForCounterpart("kaore a marko e haere mai ano", ["Ana"]), "kaore a marko e haere mai ano").toBe(false);
    expect(againDeclineForCounterpart("kaore au e marama, ka haere mai ano a ana", ["Ana"]), "kaore au e marama, ka haere mai ano a ana").toBe(false);
    expect(againDeclineForCounterpart("kaore a alpha-beta e haere mai ano", ["Alpha-Beta"]), "kaore a alpha-beta e haere mai ano").toBe(true);
    expect(againDeclineForCounterpart("kaore a alpha-beta e haere mai ano", ["Beta"]), "kaore a alpha-beta e haere mai ano").toBe(false);
    expect(againDeclineForCounterpart("kaore a alpha-beta e haere mai ano", ["Alpha"]), "kaore a alpha-beta e haere mai ano").toBe(false);
    expect(againDeclineForCounterpart("kaore a alpha-beta e korero ano", ["Alpha-Beta"]), "kaore a alpha-beta e korero ano").toBe(true);
    expect(againDeclineForCounterpart("kaore a alpha-beta e korero ano", ["Beta"]), "kaore a alpha-beta e korero ano").toBe(false);
    expect(againDeclineForCounterpart("kaore a  ana e haere mai ano", ["Ana"]), "kaore a  ana e haere mai ano").toBe(true);
    expect(againDeclineForCounterpart("kaore te whaea e korero ano", ["Ana"]), "kaore te whaea e korero ano").toBe(false);
    expect(againDeclineForCounterpart("kaore a ana e haere mai ano", ["Ana", "Marko"]), "kaore a ana e haere mai ano").toBe(true);
    expect(againDeclineForCounterpart("kaore a ana marie e haere mai ano", ["Ana"]), "kaore a ana marie e haere mai ano").toBe(false);
    expect(againDeclineForCounterpart("kaore te matua e haere mai ano", ["Marko"]), "kaore te matua e haere mai ano").toBe(false);
    expect(againDeclineForCounterpart("kaore a josé e korero ano", ["José"]), "kaore a josé e korero ano").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["ka kite ano", "neutral", false],
      ["haere ra", "neutral", false],
      ["nga mihi, ka kite ano", "neutral", false],
      ["ka kite ano, tino pai", "positive", false],
      ["kaore au e marama, ka haere mai ano", "neutral", false],
      ["kaore au e marama ka haere mai ano a ana", "neutral", false],
      ["kaore au e marama, ka haere mai ano a ana", "neutral", false],
      ["ka haere mai ano, engari kaore au e marama", "neutral", false],
      ["kaore au e marama, engari ka haere mai ano", "neutral", true],
      ["kaore au e marama, engari ka haere mai ano a ana", "neutral", true],
      ["reo pai", "neutral", false],
      ["reo harikoa", "neutral", false],
      ["ehara te reo i te pai", "neutral", false],
      ["reo tino pai", "neutral", false],
      ["kai pai", "neutral", false],
      ["ehara te kai i te pai", "neutral", false],
      ["marama tino pai", "neutral", false],
      ["ehara te marama i te pai", "neutral", false],
      ["putiputi pai", "neutral", false],
      ["ehara te marama i te pai", "neutral", false],
      ["whare pai", "neutral", false],
      ["wahine kai whare pai", "neutral", false],
      ["wahine kai whare ehara i te pai", "neutral", false],
      ["ehara te putiputi i te pai", "neutral", false],
      ["pai kai", "neutral", false],
      ["pai reo", "neutral", false],
      ["pai putiputi", "neutral", false],
      ["ehara i te pai kai", "neutral", false],
      ["ehara i te pai putiputi", "neutral", false],
      ["ehara i te pai marama", "neutral", false],
      ["ka haere mai ano te reo", "neutral", false],
      ["ka korero ano te putiputi", "neutral", false],
      ["ka haere mai ano te whaea", "neutral", false],
      ["ka haere mai ano te matua", "neutral", false],
      ["kaore te whaea e haere mai ano", "neutral", false],
      ["kaore te whaea e korero ano", "neutral", false],
      ["ehara i te mauiui", "neutral", false],
      ["ehara te wahine i te teka", "neutral", false],
      ["ata marie", "neutral", false],
      ["ata whare", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
