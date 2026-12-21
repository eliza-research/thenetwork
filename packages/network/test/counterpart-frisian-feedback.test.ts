import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("West Frisian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "de moeting wie tige noflik", "de moeting wie noflik",
      "it petear wie noflik", "de jûn wie tige noflik",
      "de moeting wie geweldich", "it petear wie geweldich",
      "de moeting wie prachtich", "de moeting wie hearlik",
      "ik haw tige genoaten fan de moeting", "ik haw tige genoaten fan it petear",
      "ik haw genoaten fan ús tiid tegearre", "wy passe goed byinoar",
      "der is goede gemy tusken ús", "wy hawwe in soad mienskiplik",
      "ik fielde my op myn gemak", "wy praten maklik",
      "it wie maklik om mei him te praten", "it petear rûn goed",
      "alles rûn goed", "de moeting rûn goed",
      "hy is tige freonlik", "sy is in geweldich persoan",
      "hy is tige goed", "ik wie bliid him te moetsjen",
      "ik wie bliid har te moetsjen",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "wy hawwe neat mienskiplik", "wy hawwe neat mei-inoar mienskiplik",
      "wy hawwe net folle mienskiplik", "wy hawwe in bytsje mienskiplik",
      "der is gjin gemy tusken ús", "wy passe net byinoar",
      "de gemy mist", "hy is net myn type",
      "sy is net myn type", "net myn type",
      "ik haw net genoaten fan de moeting", "de moeting wie net noflik",
      "ik wie net bliid him te moetsjen", "wy praten net maklik",
      "it petear rûn net goed", "hy is ûnbeskoft",
      "sy is ûnbeskoft", "ik fielde my ûngemaklik",
      "ik fielde my net op myn gemak", "de moeting wie saai",
      "it petear wie saai", "de moeting wie pynlik",
      "de moeting wie tige pynlik", "de moeting wie ferskriklik",
      "de moeting wie tige ferskriklik", "it petear wie ferskriklik",
      "de sfear wie frjemd", "de moeting wie frjemd",
      "de moeting wie middelmatich", "de moeting wie gewoan",
      "de moeting wie net geweldich", "de moeting rûn net goed",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "ik wol dy wer moetsje", "ik soe dy graach wer moetsje",
      "ik wol wer moetsje", "ik wol ana wer moetsje",
      "ik soe ana graach wer moetsje", "ik wol ana maria wer moetsje",
      "ik soe ana maria graach wer moetsje", "litte wy wer moetsje",
      "ik hoopje dat wy wer moetsje", "ik wol dy wer sjen",
      "ik wol wer mei dy prate", "ik soe graach wer moetsje",
      "ik wol alpha-beta wer moetsje",
      "de moeting wie geweldich, ik wol dy wer moetsje",
      "litte wy wer moetsje gau", "ik wol marko wer moetsje",
      "ik soe marko graach wer moetsje",
      "ik bin net wis, mar ik wol dy wer moetsje",
      "tankewol tige, ik wol dy wer moetsje",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ik wol dy net wer moetsje", "ik wol dy net wer sjen",
      "ik bin net ynteressearre om dy wer te moetsjen", "ik bin net ynteressearre om wer te moetsjen",
      "wy hoege net wer te moetsjen", "ien kear is genôch",
      "in twadde moeting is net nedich", "ik  wol dy net wer moetsje",
      "de moeting rûn goed, mar ik wol dy net wer moetsje",
      "ik wol dy net wer moetsje gau", "ik  bin net ynteressearre om wer te moetsjen",
      "de moeting wie geweldich, mar ik wol dy net wer moetsje",
      "wy hawwe neat mienskiplik, ik wol dy net wer moetsje",
      "ik bin net ynteressearre om dy wer te moetsjen gau",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ik wol ana net wer moetsje", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ik wol ana net wer moetsje", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ik wol marko net wer moetsje", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ik bin net ynteressearre om ana wer te moetsjen", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ik bin net ynteressearre om ana maria wer te moetsjen", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ik wol ana maria net wer moetsje", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ik wol ana maria net wer moetsje", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ik wol josé net wer moetsje", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ik wol josé net wer moetsje", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("ik wol josé net wer moetsje", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ik wol robin net wer moetsje", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("ik wol robin net wer moetsje", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("ik wol jon net wer moetsje", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("ik wol ana wer moetsje", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ik wol dy film wer sjen", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ik wol myn broer net wer moetsje", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ik wol dy net wer moetsje", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ik wol marko net wer moetsje", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ik bin net wis, ik wol ana wer moetsje", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ik wol alpha-beta net wer moetsje", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ik wol alpha-beta net wer moetsje", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ik wol alpha-beta net wer moetsje", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("ik bin net ynteressearre om alpha-beta wer te moetsjen", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ik bin net ynteressearre om alpha-beta wer te moetsjen", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ik  wol ana net wer moetsje", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ik wol myn suster net wer moetsje", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ik wol ana net wer moetsje", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ik bin net ynteressearre om ana maria wer te moetsjen", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ik wol myn broer net wer moetsje", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ik wol ana net wer moetsje gau", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["tankewol", "neutral", false],
      ["tankewol tige", "neutral", false],
      ["nochris tankewol", "neutral", false],
      ["tankewol nochris", "neutral", false],
      ["ik bin net wis, ik wol dy wer moetsje", "neutral", false],
      ["miskien litte wy wer moetsje", "neutral", false],
      ["ik bin net wis, ik wol ana wer moetsje", "neutral", false],
      ["ik wol dy wer moetsje, mar ik bin net wis", "neutral", false],
      ["ik bin net wis, mar ik wol dy wer moetsje", "neutral", true],
      ["ik bin net wis, mar ik wol ana wer moetsje", "neutral", true],
      ["de film wie geweldich", "neutral", false],
      ["de film wie saai", "neutral", false],
      ["de film wie noflik", "neutral", false],
      ["de film wie ferskriklik", "neutral", false],
      ["de kofje wie lekker", "neutral", false],
      ["de kofje wie ferskriklik", "neutral", false],
      ["it iten wie lekker", "neutral", false],
      ["it iten wie ferskriklik", "neutral", false],
      ["de muzyk wie geweldich", "neutral", false],
      ["it waar wie ferskriklik", "neutral", false],
      ["it plak wie geweldich", "neutral", false],
      ["it personiel wie freonlik", "neutral", false],
      ["it personiel wie ûnbeskoft", "neutral", false],
      ["de stoel wie ûngemaklik", "neutral", false],
      ["ik hâld fan dy kofje", "neutral", false],
      ["ik hâld net fan dy kofje", "neutral", false],
      ["ik hâld fan dy film", "neutral", false],
      ["ik hâld fan dy muzyk", "neutral", false],
      ["ik hâld net fan dy film", "neutral", false],
      ["ik wol dy film wer sjen", "neutral", false],
      ["ik wol dy muzyk wer hearre", "neutral", false],
      ["ik wol myn broer wer moetsje", "neutral", false],
      ["ik wol myn suster wer moetsje", "neutral", false],
      ["ik wol myn broer net wer moetsje", "neutral", false],
      ["ik wol myn suster net wer moetsje", "neutral", false],
      ["de moeting wie net saai", "neutral", false],
      ["it petear wie net saai", "neutral", false],
      ["hy is net ûnbeskoft", "neutral", false],
      ["de moeting wie net frjemd", "neutral", false],
      ["de moeting wie net ferskriklik", "neutral", false],
      ["de moeting wie net pynlik", "neutral", false],
      ["ik bin wurch", "neutral", false],
      ["ik bin hongerich", "neutral", false],
      ["ik wurkje moarn", "neutral", false],
      ["wy moetsje moarn", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
