import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Esperanto counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "la renkontiĝo estis tre agrabla", "la renkontiĝo estis agrabla",
      "la konversacio estis agrabla", "la vespero estis tre agrabla",
      "la renkontiĝo estis bonega", "la konversacio estis bonega",
      "la renkontiĝo estis mirinda", "la renkontiĝo estis ĝojiga",
      "mi tre ĝuis la renkontiĝon", "mi tre ĝuis la konversacion",
      "mi ĝuis nian tempon kune", "ni kongruas bone",
      "estas bona kemio inter ni", "ni havas multon komunan",
      "mi sentis min komforta", "ni facile babilis",
      "estis facile babili kun li", "nia konversacio fluis bone",
      "ĉio iris bone", "la renkontiĝo iris bone",
      "li estas tre afabla", "ŝi estas bonega persono",
      "li estas tre bona", "mi ĝojis renkonti lin",
      "mi ĝojis renkonti ŝin",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ni havas nenion komunan", "ni ne havas ion komunan",
      "ni havas malmulton komunan", "ni ne havas multon komunan",
      "ne estas kemio inter ni", "ni ne kongruas",
      "la kemio mankas", "li ne estas mia tipo",
      "ŝi ne estas mia tipo", "ne mia tipo",
      "mi ne ĝuis la renkontiĝon", "la renkontiĝo ne estis agrabla",
      "mi ne ĝojis renkonti lin", "ni ne facile babilis",
      "la konversacio ne fluis bone", "li estas malĝentila",
      "ŝi estas kruda", "mi sentis min malkomforta",
      "mi sentis min nekomforta", "la renkontiĝo estis enuiga",
      "la konversacio estis enuiga", "la renkontiĝo estis ĝena",
      "la renkontiĝo estis tre ĝena", "la renkontiĝo estis terura",
      "la renkontiĝo estis tre terura", "la konversacio estis terura",
      "la etoso estis stranga", "la renkontiĝo estis stranga",
      "la renkontiĝo estis mezbona", "la renkontiĝo estis ordinara",
      "la renkontiĝo ne estis bonega", "la renkontiĝo ne iris bone",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "mi volas renkontiĝi kun vi denove", "mi ŝatus renkontiĝi kun vi denove",
      "mi volas renkontiĝi denove", "mi volas renkontiĝi kun ana denove",
      "mi ŝatus renkontiĝi kun ana denove", "mi volas renkontiĝi kun ana maria denove",
      "mi ŝatus renkontiĝi kun ana maria denove", "ni renkontiĝu denove",
      "mi esperas ke ni renkontiĝos denove", "mi volas renkonti vin denove",
      "mi volas babili kun vi denove", "mi ŝatus renkontiĝi denove",
      "mi volas renkontiĝi kun alpha-beta denove",
      "la renkontiĝo estis bonega, mi volas renkontiĝi kun vi denove",
      "ni renkontiĝu denove baldaŭ", "mi volas renkontiĝi kun marko denove",
      "mi ŝatus renkontiĝi kun marko denove",
      "mi ne estas certa, sed mi volas renkontiĝi kun vi denove",
      "dankon multe, mi volas renkontiĝi kun vi denove",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "mi ne volas renkontiĝi kun vi denove", "mi ne volas renkonti vin denove",
      "mi ne interesiĝas renkontiĝi kun vi denove", "mi ne interesiĝas renkontiĝi denove",
      "ni ne bezonas renkontiĝi denove", "unu fojo sufiĉas",
      "dua renkontiĝo ne necesas", "mi  ne volas renkontiĝi kun vi denove",
      "la renkontiĝo iris bone, sed mi ne volas renkontiĝi kun vi denove",
      "mi ne volas renkontiĝi kun vi denove baldaŭ", "mi  ne interesiĝas renkontiĝi denove",
      "la renkontiĝo estis bonega, sed mi ne volas renkontiĝi kun vi denove",
      "ni havas nenion komunan, mi ne volas renkontiĝi kun vi denove",
      "mi ne interesiĝas renkontiĝi kun vi denove baldaŭ",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun ana denove", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun ana denove", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun marko denove", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("mi ne interesiĝas renkontiĝi kun ana denove", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("mi ne interesiĝas renkontiĝi kun ana maria denove", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun ana maria denove", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun ana maria denove", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun josé denove", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun josé denove", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun josé denove", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun robin denove", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun robin denove", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun jon denove", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("mi volas renkontiĝi kun ana denove", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mi volas rigardi tiun filmon denove", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun mia frato denove", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun vi denove", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun marko denove", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mi ne estas certa, mi volas renkontiĝi kun ana denove", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun alpha-beta denove", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun alpha-beta denove", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun alpha-beta denove", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("mi ne interesiĝas renkontiĝi kun alpha-beta denove", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("mi ne interesiĝas renkontiĝi kun alpha-beta denove", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("mi  ne volas renkontiĝi kun ana denove", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun mia fratino denove", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun ana denove", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("mi ne interesiĝas renkontiĝi kun ana maria denove", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun mia frato denove", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("mi ne volas renkontiĝi kun ana denove baldaŭ", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["dankon", "neutral", false],
      ["dankon multe", "neutral", false],
      ["denove dankon", "neutral", false],
      ["dankon denove", "neutral", false],
      ["mi ne estas certa, mi volas renkontiĝi kun vi denove", "neutral", false],
      ["eble ni renkontiĝu denove", "neutral", false],
      ["mi ne estas certa, mi volas renkontiĝi kun ana denove", "neutral", false],
      ["mi volas renkontiĝi kun vi denove, sed mi ne estas certa", "neutral", false],
      ["mi ne estas certa, sed mi volas renkontiĝi kun vi denove", "neutral", true],
      ["mi ne estas certa, sed mi volas renkontiĝi kun ana denove", "neutral", true],
      ["la filmo estis bonega", "neutral", false],
      ["la filmo estis enuiga", "neutral", false],
      ["la filmo estis agrabla", "neutral", false],
      ["la filmo estis terura", "neutral", false],
      ["la kafo estis bongusta", "neutral", false],
      ["la kafo estis terura", "neutral", false],
      ["la manĝaĵo estis bongusta", "neutral", false],
      ["la manĝaĵo estis terura", "neutral", false],
      ["la muziko estis bonega", "neutral", false],
      ["la vetero estis terura", "neutral", false],
      ["la loko estis bonega", "neutral", false],
      ["la personaro estis afabla", "neutral", false],
      ["la personaro estis malĝentila", "neutral", false],
      ["la seĝo estis malkomforta", "neutral", false],
      ["mi ŝatas tiun kafon", "neutral", false],
      ["mi ne ŝatas tiun kafon", "neutral", false],
      ["mi ŝatas tiun filmon", "neutral", false],
      ["mi ŝatas tiun muzikon", "neutral", false],
      ["mi ne ŝatas tiun filmon", "neutral", false],
      ["mi volas rigardi tiun filmon denove", "neutral", false],
      ["mi volas aŭskulti tiun muzikon denove", "neutral", false],
      ["mi volas renkontiĝi kun mia frato denove", "neutral", false],
      ["mi volas renkontiĝi kun mia fratino denove", "neutral", false],
      ["mi ne volas renkontiĝi kun mia frato denove", "neutral", false],
      ["mi ne volas renkontiĝi kun mia fratino denove", "neutral", false],
      ["la renkontiĝo ne estis enuiga", "neutral", false],
      ["la konversacio ne estis enuiga", "neutral", false],
      ["li ne estas malĝentila", "neutral", false],
      ["la renkontiĝo ne estis stranga", "neutral", false],
      ["la renkontiĝo ne estis terura", "neutral", false],
      ["la renkontiĝo ne estis ĝena", "neutral", false],
      ["mi estas laca", "neutral", false],
      ["mi estas malsata", "neutral", false],
      ["mi laboras morgaŭ", "neutral", false],
      ["ni renkontiĝos morgaŭ", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
