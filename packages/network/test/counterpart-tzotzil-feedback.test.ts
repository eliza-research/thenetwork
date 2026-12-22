import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Tzotzil counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "toj lek",
      "lek",
      "lek ko'ntontik",
      "lek k'op xchi'uk vinik",
      "toj lek k'op xchi'uk vinik",
      "lek ko'nton",
      "toj lek ko'nton",
      "toj lek vinik",
      "lek vinik",
      "muyubaj vinik",
      "toj muyubaj vinik",
      "toj lek, lek ko'nton",
      "lek ko'ntontik, lek k'op xchi'uk vinik",
      "muyubaj vinik, lek ko'nton",
      "toj lek vinik, lek ko'ntontik",
      "lek, toj lek",
      "toj lek, toj lek ko'nton",
      "lek k'op xchi'uk vinik, muyubaj vinik",
      "toj lek vinik, lek ko'nton",
      "lek ko'nton, lek",
      "toj lek ko'nton, toj lek vinik",
      "lekil vinik",
      "toj lekil vinik",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "mu jmojuk",
      "bik'it jmoj",
      "mu lekuk k'op xchi'uk vinik",
      "mu lekuk",
      "mu lekuk vinik",
      "mu lekiluk",
      "chopol vinik",
      "toj chopol vinik",
      "k'ux ko'nton",
      "toj k'ux ko'nton",
      "ak'obal",
      "toj k'ux",
      "bik'it lek",
      "k'ux",
      "mu lekuk ko'ntontik",
      "mu lekuk ko'nton",
      "mu lekuk, k'ux ko'nton",
      "mu jmojuk, mu lekuk k'op xchi'uk vinik",
      "toj k'ux, k'ux ko'nton",
      "toj chopol vinik, mu lekiluk",
      "bik'it lek, bik'it jmoj",
      "k'ux ko'nton, mu jmojuk",
      "mu lekuk ko'nton, mu lekuk vinik",
      "ak'obal, mu lekuk k'op xchi'uk vinik",
      "chopol vinik, mu lekiluk",
      "k'ux ko'nton, mu lekuk vinik",
      "bik'it lek, mu lekuk k'op xchi'uk vinik",
      "k'ux, mu lekiluk",
      "toj k'ux ko'nton, mu lekuk vinik",
      "toj k'ux, mu jmojuk",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "cha' il",
      "cha' il",
      "cha' il ana",
      "cha' il ana marie",
      "cha' k'op xchi'uk ana",
      "cha' k'op xchi'uk ana marie",
      "cha' k'op xchi'uk",
      "cha' il alpha-beta",
      "toj lek, cha' il",
      "cha' il marko",
      "cha' k'op xchi'uk marko",
      "mu jna'uk, pero cha' il",
      "kolaval, cha' il",
      "cha' k'op xchi'uk vinik",
      "cha' k'op xchi'uk vinik",
      "toj lek, cha' il",
      "lek ko'ntontik, cha' il",
      "cha' il josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "mu cha' iluk",
      "mu iluk",
      "mu cha' k'opojuk xchi'uk",
      "mu cha'uk",
      "cha' mu iluk",
      "mu  cha' iluk",
      "toj lek, pero mu cha' iluk",
      "mu cha' k'opojuk xchi'uk vinik",
      "mu  cha' k'opojuk xchi'uk",
      "toj lek, pero mu iluk",
      "mu jmojuk, mu iluk",
      "mu cha' iluk vinik",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("mu cha' iluk ana", ["Ana"]), "mu cha' iluk ana").toBe(true);
    expect(againDeclineForCounterpart("mu cha' iluk ana", ["Marko"]), "mu cha' iluk ana").toBe(false);
    expect(againDeclineForCounterpart("mu cha' iluk marko", ["Marko"]), "mu cha' iluk marko").toBe(true);
    expect(againDeclineForCounterpart("mu cha' k'opojuk xchi'uk ana", ["Ana"]), "mu cha' k'opojuk xchi'uk ana").toBe(true);
    expect(againDeclineForCounterpart("mu cha' iluk ana marie", ["Ana Marie"]), "mu cha' iluk ana marie").toBe(true);
    expect(againDeclineForCounterpart("mu cha' k'opojuk xchi'uk ana marie", ["Ana Marie"]), "mu cha' k'opojuk xchi'uk ana marie").toBe(true);
    expect(againDeclineForCounterpart("mu cha' k'opojuk xchi'uk ana marie", ["Ana"]), "mu cha' k'opojuk xchi'uk ana marie").toBe(false);
    expect(againDeclineForCounterpart("mu cha' k'opojuk xchi'uk marko", ["Marko"]), "mu cha' k'opojuk xchi'uk marko").toBe(true);
    expect(againDeclineForCounterpart("mu cha' k'opojuk xchi'uk ana", ["Marko"]), "mu cha' k'opojuk xchi'uk ana").toBe(false);
    expect(againDeclineForCounterpart("mu cha' iluk josé", ["José"]), "mu cha' iluk josé").toBe(true);
    expect(againDeclineForCounterpart("mu cha' iluk josé", ["Jos"]), "mu cha' iluk josé").toBe(false);
    expect(againDeclineForCounterpart("mu cha' iluk josé", ["José"]), "mu cha' iluk josé").toBe(true);
    expect(againDeclineForCounterpart("mu cha' iluk robin", ["Robin"]), "mu cha' iluk robin").toBe(true);
    expect(againDeclineForCounterpart("mu cha' iluk robin", ["Rob"]), "mu cha' iluk robin").toBe(false);
    expect(againDeclineForCounterpart("mu cha' iluk jon", ["Jo"]), "mu cha' iluk jon").toBe(false);
    expect(againDeclineForCounterpart("cha' il ana", ["Ana"]), "cha' il ana").toBe(false);
    expect(againDeclineForCounterpart("mu cha' iluk vun", ["Ana"]), "mu cha' iluk vun").toBe(false);
    expect(againDeclineForCounterpart("mu cha' iluk me'", ["Ana"]), "mu cha' iluk me'").toBe(false);
    expect(againDeclineForCounterpart("mu cha' iluk", ["Ana"]), "mu cha' iluk").toBe(true);
    expect(againDeclineForCounterpart("mu cha' iluk marko", ["Ana"]), "mu cha' iluk marko").toBe(false);
    expect(againDeclineForCounterpart("mu jna'uk, cha' il ana", ["Ana"]), "mu jna'uk, cha' il ana").toBe(false);
    expect(againDeclineForCounterpart("mu cha' iluk alpha-beta", ["Alpha-Beta"]), "mu cha' iluk alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("mu cha' iluk alpha-beta", ["Beta"]), "mu cha' iluk alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mu cha' iluk alpha-beta", ["Alpha"]), "mu cha' iluk alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mu cha' k'opojuk xchi'uk alpha-beta", ["Alpha-Beta"]), "mu cha' k'opojuk xchi'uk alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("mu cha' k'opojuk xchi'uk alpha-beta", ["Beta"]), "mu cha' k'opojuk xchi'uk alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mu  cha' iluk ana", ["Ana"]), "mu  cha' iluk ana").toBe(true);
    expect(againDeclineForCounterpart("mu cha' k'opojuk xchi'uk me'", ["Ana"]), "mu cha' k'opojuk xchi'uk me'").toBe(false);
    expect(againDeclineForCounterpart("mu cha' iluk ana", ["Ana", "Marko"]), "mu cha' iluk ana").toBe(true);
    expect(againDeclineForCounterpart("mu cha' iluk ana marie", ["Ana"]), "mu cha' iluk ana marie").toBe(false);
    expect(againDeclineForCounterpart("mu cha' iluk mamal", ["Marko"]), "mu cha' iluk mamal").toBe(false);
    expect(againDeclineForCounterpart("mu cha' k'opojuk xchi'uk josé", ["José"]), "mu cha' k'opojuk xchi'uk josé").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["kolaval", "neutral", false],
      ["cha' kolaval", "neutral", false],
      ["kolaval, toj lek", "positive", false],
      ["mu jna'uk, cha' il", "neutral", false],
      ["mu jna'uk il ana", "neutral", false],
      ["mu jna'uk, cha' il ana", "neutral", false],
      ["cha' il, pero mu jna'uk", "neutral", false],
      ["mu jna'uk, pero cha' il", "neutral", true],
      ["mu jna'uk, pero cha' il ana", "neutral", true],
      ["vun lek", "neutral", false],
      ["vun lekil", "neutral", false],
      ["vun mu lekuk", "neutral", false],
      ["vun toj lek", "neutral", false],
      ["vaj lek", "neutral", false],
      ["vaj mu lekuk", "neutral", false],
      ["vo' toj lek", "neutral", false],
      ["vo' mu lekuk", "neutral", false],
      ["nichim lek", "neutral", false],
      ["vo' mu lekuk", "neutral", false],
      ["na lek", "neutral", false],
      ["vinik vaj na lek", "neutral", false],
      ["vinik vaj na mu lekuk", "neutral", false],
      ["nichim mu lekuk", "neutral", false],
      ["lek vaj", "neutral", false],
      ["lek vun", "neutral", false],
      ["lek nichim", "neutral", false],
      ["mu lekuk vaj", "neutral", false],
      ["mu lekuk nichim", "neutral", false],
      ["mu lekuk vo'", "neutral", false],
      ["cha' il vun", "neutral", false],
      ["cha' k'op xchi'uk nichim", "neutral", false],
      ["cha' il me'", "neutral", false],
      ["cha' il mamal", "neutral", false],
      ["mu cha' iluk me'", "neutral", false],
      ["mu cha' k'opojuk xchi'uk me'", "neutral", false],
      ["mu k'uxuk ko'nton", "neutral", false],
      ["mu chopoluk vinik", "neutral", false],
      ["ok'om abtel", "neutral", false],
      ["ok'om ta na", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
