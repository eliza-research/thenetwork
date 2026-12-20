import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Tagalog counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "nagustuhan ko ang pagkikita", "masaya ang pagkikita",
      "maganda ang usapan", "magkasundo kami",
      "talagang magkasundo kami", "madaling kausap siya",
      "madali siyang kausap", "tawa kami nang tawa",
      "nag-enjoy ako", "marami kaming pagkakapareho",
      "mabait siya", "palakaibigan siya",
      "maayos ang lahat", "masaya akong nakilala siya",
      "gusto ko siya", "gusto ko ang pagkikita",
      "maganda ang gabi", "maganda ang usapan namin",
      "nakakatawa siya", "masaya ang usapan",
      "maganda ang pagkikita", "komportable ako",
      "masaya ang gabi", "maganda ang pagkikita namin",
      "masaya ang pagkikita namin",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "hindi kami magkasundo", "wala kaming pagkakapareho",
      "wala kaming masyadong pagkakapareho",
      "kaunti lang ang pagkakapareho namin", "hindi ko type",
      "hindi ko siya type", "hindi ko nagustuhan ang pagkikita",
      "nakakabagot ang pagkikita", "nakakabagot ang usapan",
      "nakakailang ang pagkikita", "nakaramdam ako ng ilang",
      "hindi ako komportable", "bastos siya",
      "pangit ang pagkikita", "kakaiba ang pakiramdam",
      "walang espesyal", "hindi masaya ang pagkikita",
      "hindi maganda ang pagkikita", "bastos siya, nakakabagot ang usapan",
      "hindi kami magkasundo, walang espesyal",
      "nakakailang ang pagkikita, bastos siya",
      "wala kaming pagkakapareho, hindi ko siya type",
      "pangit ang pagkikita, kakaiba ang pakiramdam",
      "hindi ako komportable, nakaramdam ako ng ilang",
      "nakakabagot ang pagkikita, hindi masaya ang pagkikita",
      "hindi ko nagustuhan ang pagkikita, bastos siya",
      "kaunti lang ang pagkakapareho namin, hindi kami magkasundo",
      "walang espesyal, nakakabagot ang usapan",
      "hindi maganda ang pagkikita, pangit ang pagkikita",
      "bastos siya, hindi kami magkasundo",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("negated praise in either word order reads negative, never positive", () => {
    const negated = [
      "hindi magkasundo kami", "hindi kami magkasundo",
      "talagang hindi magkasundo kami", "hindi talaga magkasundo kami",
      "hindi masaya ang pagkikita", "hindi masaya ang pagkikita namin",
      "hindi masaya ang usapan", "hindi maganda ang usapan",
      "hindi masaya ang gabi", "hindi maganda ang gabi",
      "hindi maganda ang pagkikita namin",
      "hindi komportable ako", "hindi ako komportable",
      "hindi mabait siya", "hindi siya mabait",
      "hindi palakaibigan siya", "hindi nakakatawa siya",
      "hindi madaling kausap siya", "hindi siya madaling kausap",
      "hindi madali siyang kausap", "hindi nag-enjoy ako",
      "hindi maayos ang lahat", "hindi masaya akong nakilala siya",
      "hindi marami kaming pagkakapareho",
      "hindi ko gusto siya", "hindi ko gusto ang pagkikita",
    ];
    for (const sample of negated) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
      expect(feedbackOf(sample).again, sample).toBe(false);
    }
    // Positive controls: the same praise without the negation
    // still reads positive, and negated film praise stays unread.
    for (const sample of [
      "magkasundo kami", "talagang magkasundo kami",
      "masaya ang pagkikita", "masaya ang usapan",
      "maganda ang gabi", "masaya ang pagkikita namin",
      "komportable ako", "mabait siya", "madaling kausap siya",
      "nag-enjoy ako", "maayos ang lahat",
      "masaya akong nakilala siya", "marami kaming pagkakapareho",
      "gusto ko siya", "gusto ko ang pagkikita",
    ]) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
      expect(feedbackOf(sample).again, sample).toBe(false);
    }
    for (const sample of ["hindi masaya ang pelikula", "hindi maganda ang pelikula"]) {
      expect(feedbackOf(sample).sentiment, sample).toBe("neutral");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "gusto kong makipagkita ulit", "gusto kong makipagkita sa kanya ulit",
      "gusto ko siyang makita ulit", "kita ulit tayo",
      "magkita ulit tayo", "gusto kong makipagkita kay Ana ulit",
      "gusto kong makita si Ana ulit", "gusto kong ulitin ito",
      "masaya ang pagkikita, gusto kong makipagkita ulit",
      "sana magkita ulit tayo", "sana makipagkita ulit",
      "gusto kong makipagkita kay Marko ulit",
      "gusto kong makita si Linh ulit",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ayokong makipagkita ulit", "ayoko nang makipagkita ulit",
      "hindi ko gustong makipagkita ulit", "isang beses lang, sapat na",
      "wala akong balak makipagkita ulit", "ayokong ulitin ito",
      "ayokong  makipagkita  ulit", "ayokong makita siya ulit",
      "hindi ko gustong makita siya ulit", "Ayokong makipagkita ulit.",
      "AYOKONG MAKIPAGKITA ULIT.", "Ayokong  makipagkita  ulit.",
      "isang beses, sapat na", "wala akong balak na makipagkita ulit",
      "ayokong makipagkita sa kanya ulit",
      "hindi ko gustong makipagkita sa kanya ulit",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ayokong makipagkita kay Ana ulit", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ayokong makipagkita kay Ana ulit", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ayokong makipagkita kay Marko ulit", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("hindi ko gustong makita si Ana ulit", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ayokong makita si Ana ulit", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ayoko nang makipagkita kay Ana ulit", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ayokong makipagkita kay Linh ulit", ["Linh"])).toBe(true);
    expect(againDeclineForCounterpart("hindi ko gustong makita si Linh ulit", ["Linh"])).toBe(true);
    expect(againDeclineForCounterpart("ayokong makipagkita kay Ana ulit", ["Linh"])).toBe(false);
    expect(againDeclineForCounterpart("ayokong makipagkita kay José ulit", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ayokong makipagkita kay José ulit", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("ayokong makita si Robin ulit", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("ayokong makita si Robin ulit", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("ayokong makita si Jon ulit", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("gusto kong makipagkita kay Ana ulit", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ayokong panoorin ulit ang pelikula", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ayokong makipagkita sa kapatid ko ulit", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ayokong makipagkita ulit", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("hindi ko gustong makipagkita kay Ana ulit", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ayokong makipagkita kay Marko ulit", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ayokong makipagkita kay Minh ulit", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("hindi ko gustong makita si Minh ulit", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("baka gusto kong makipagkita kay Ana ulit", ["Ana"])).toBe(false);
  });

  test("double-spaced multiword markers and two-word names read exactly", () => {
    // The marker gate sees the collapsed text, so a cue whose
    // only marker is a multiword phrase reads the same double-
    // spaced, tabbed or single-spaced.
    for (const sample of [
      "maayos ang lahat", "maayos  ang  lahat",
      "madaling kausap siya", "madaling  kausap siya",
      "madali siyang kausap", "madali  siyang  kausap",
    ]) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
      expect(feedbackOf(sample).again, sample).toBe(false);
    }
    for (const sample of [
      "hindi madaling kausap siya", "hindi madaling  kausap siya",
      "hindi maayos ang lahat", "hindi maayos\tang\tlahat",
    ]) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
      expect(feedbackOf(sample).again, sample).toBe(false);
    }
    for (const sample of [
      "isang beses lang, sapat na", "isang beses lang, sapat  na",
      "isang beses lang, sapat\nna",
    ]) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
    // Benign controls: collapsing whitespace invents no cue.
    for (const sample of [
      "maayos  ang  pelikula", "sapat  na ang kape",
      "hindi masaya  ang pelikula", "salamat  ulit",
    ]) {
      expect(feedbackOf(sample).sentiment, sample).toBe("neutral");
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, ["Ana"]), sample).toBe(false);
    }
    // A two-word (or longer) name declines only that full name,
    // never either token alone or a prefix of it.
    expect(againDeclineForCounterpart("ayokong makipagkita kay Ana Maria ulit", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ayokong makipagkita kay Ana Maria ulit", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ayokong makipagkita kay Ana Maria ulit", ["Maria"])).toBe(false);
    expect(againDeclineForCounterpart("ayokong makipagkita kay Ana Maria ulit", ["Ana Mari"])).toBe(false);
    expect(againDeclineForCounterpart("ayokong makita si Mary Ann ulit", ["Mary Ann"])).toBe(true);
    expect(againDeclineForCounterpart("hindi ko gustong makita si Juan Carlos ulit", ["Juan Carlos"])).toBe(true);
    expect(againDeclineForCounterpart("ayokong makipagkita kay Ana Maria Clara ulit", ["Ana Maria Clara"])).toBe(true);
    expect(againDeclineForCounterpart("ayokong makipagkita kay Ana Maria Clara ulit", ["Ana Maria"])).toBe(false);
    expect(againDeclineForCounterpart("ayokong  makipagkita  kay  Ana  Maria  ulit", ["Ana Maria"])).toBe(true);
    expect(feedbackOf("ayokong makipagkita kay Ana Maria ulit").again).toBe(false);
    // Positive controls: a two-word name still reads as a
    // meet-again, and a hedge over it still blocks the repeat.
    expect(feedbackOf("gusto kong makipagkita kay Ana Maria ulit").again).toBe(true);
    expect(feedbackOf("gusto kong makita si Mary Ann ulit").again).toBe(true);
    expect(againDeclineForCounterpart("gusto kong makipagkita kay Ana Maria ulit", ["Ana Maria"])).toBe(false);
    for (const sample of [
      "baka gusto kong makipagkita kay Ana Maria ulit",
      "siguro gusto kong makita si Mary Ann ulit",
      "gusto kong makipagkita kay Ana Maria ulit, pero hindi ako sigurado",
    ]) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, ["Ana Maria"]), sample).toBe(false);
    }
    // Stoplisted tokens never join a name.
    expect(againDeclineForCounterpart("ayokong makipagkita kay Ana bukas ulit", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ayokong makipagkita kay kapatid ulit", ["Ana"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["salamat ulit", "neutral", false],
      ["salamat nang marami", "neutral", false],
      ["salamat", "neutral", false],
      ["hindi ako sigurado kung gusto kong makipagkita ulit", "neutral", false],
      ["baka gusto kong makipagkita ulit", "neutral", false],
      ["baka gusto kong makipagkita kay Ana ulit", "neutral", false],
      ["hindi ako sigurado kung gusto kong makipagkita kay Ana ulit", "neutral", false],
      ["siguro gusto kong makita si Ana ulit", "neutral", false],
      ["gusto kong makipagkita kay Ana ulit, pero hindi ako sigurado", "neutral", false],
      ["gusto ko ang kape", "neutral", false],
      ["gusto ko ang pagkain", "neutral", false],
      ["gusto ko ang musika", "neutral", false],
      ["gusto ko ang pelikula", "neutral", false],
      ["hindi ko gusto ang kape", "neutral", false],
      ["ang kape, gusto ko", "neutral", false],
      ["ang musika, hindi ko gusto", "neutral", false],
      ["hindi nakakabagot ang pagkikita", "neutral", false],
      ["hindi nakakabagot ang usapan", "neutral", false],
      ["hindi siya bastos", "neutral", false],
      ["hindi nakakailang ang pagkikita", "neutral", false],
      ["hindi pangit ang pagkikita", "neutral", false],
      ["nakakabagot ang pelikula", "neutral", false],
      ["masarap ang pagkain", "neutral", false],
      ["maganda ang panahon", "neutral", false],
      ["bastos ang tauhan", "neutral", false],
      ["mabait ang tauhan", "neutral", false],
      ["gusto kong panoorin ulit ang pelikula", "neutral", false],
      ["ayokong panoorin ulit ang pelikula", "neutral", false],
      ["pagod ako", "neutral", false],
      ["kape ulit", "neutral", false],
      ["darating siya bukas", "neutral", false],
      ["hindi ako sigurado", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["maganda ang pelikula", "neutral", false],
      ["matigas ang upuan", "neutral", false],
      ["it was great, salamat nang marami", "positive", false],
      ["masarap ang kape", "neutral", false],
      ["hindi kakaiba ang pakiramdam", "neutral", false],
      ["pangit ang panahon", "neutral", false],
      ["maganda ang restaurant", "neutral", false],
      ["ang kape gusto ko", "neutral", false],
      ["baka kita ulit tayo", "neutral", false],
      ["kakaiba ang pelikula", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
