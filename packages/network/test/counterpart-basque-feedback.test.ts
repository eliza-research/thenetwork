import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Basque counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "zoragarria izan zen", "elkarrizketa zoragarria izan zen",
      "hitzordua zoragarria izan zen", "bikaina izan zen",
      "ederra izan zen", "oso ondo konpondu ginen",
      "konexio ona izan genuen", "kimika ona izan genuen",
      "asko gozatu nuen", "erraza izan zen berarekin hitz egitea",
      "elkarrizketa erraza izan zen", "elkarrizketa gustatu zitzaidan",
      "primeran pasatu nuen", "primeran pasatu genuen",
      "oso ondo pasatu nuen", "oso ondo joan zen",
      "dena oso ondo joan zen", "oso atsegina da",
      "oso jatorra da", "oso dibertigarria da",
      "elkarrizketa bikaina izan zen", "hitzordua bikaina izan zen",
      "oso gustura egon nintzen",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ez dugu ezer komunean", "ez genuen ezer komunean",
      "ez dugu askorik komunean", "ez zen kimikarik izan",
      "ez genuen konexiorik izan", "ez dugu kimikarik",
      "ez da nire mota", "ez da nire estiloa",
      "ez zitzaidan gustatu", "ez nuen gozatu",
      "ez zitzaidan elkarrizketa gustatu", "zakarra izan zen",
      "desatsegina izan zen", "ez zen zoragarria izan",
      "ez zen ondo joan", "deseroso sentitu nintzen",
      "oso txarra izan zen", "izugarria izan zen",
      "elkarrizketa aspergarria izan zen", "aspergarria izan zen",
      "deserosoa izan zen", "giroa arraroa izan zen",
      "arraroa izan zen", "hala-hola izan zen",
      "ez zen bikaina izan", "ez nintzen gustura egon",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "berriro geratu nahiko nuke", "berriro elkartu nahiko nuke",
      "berriro ikusi nahiko nuke", "zurekin berriro geratu nahiko nuke",
      "berriro zurekin geratu nahiko nuke", "anarekin berriro geratu nahiko nuke",
      "ana mariarekin berriro geratu nahiko nuke", "berriro anarekin geratu nahiko nuke",
      "ana berriro ikusi nahiko nuke", "berriro ana ikusi nahiko nuke",
      "espero dut berriro geratuko garela", "geratu gaitezen berriro",
      "zurekin berriro hitz egin nahiko nuke", "berriro hitz egin nahiko nuke",
      "berriro geratu nahi dut", "alpha-betarekin berriro geratu nahiko nuke",
      "zoragarria izan zen, berriro geratu nahiko nuke",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ez dut berriro geratu nahi", "ez nuke berriro geratu nahi",
      "ez dut berriro elkartu nahi", "nahiago dut berriro ez geratu",
      "ez dut interesik berriro geratzeko", "ez dut zurekin berriro geratu nahi",
      "ez dut berriro zurekin geratu nahi", "ez nuke zurekin berriro geratu nahi",
      "ez dut zu berriro ikusi nahi", "ez nuke zu berriro ikusi nahi",
      "behin nahikoa da", "ez da beharrezkoa berriro geratzea",
      "ez  dut berriro geratu nahi", "oso ondo joan zen baina ez dut berriro geratu nahi",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ez dut anarekin berriro geratu nahi", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ez dut anarekin berriro geratu nahi", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ez dut markorekin berriro geratu nahi", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ez dut berriro anarekin geratu nahi", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ez nuke anarekin berriro geratu nahi", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nahiago dut anarekin berriro ez geratu", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ez dut interesik anarekin berriro geratzeko", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ez dut ana berriro ikusi nahi", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ez dut ana berriro ikusi nahi", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("nahiago dut ana berriro ez ikusi", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ez dut interesik ana berriro ikusteko", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ez dut ana mariarekin berriro geratu nahi", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ez dut ana mariarekin berriro geratu nahi", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ez dut josérekin berriro geratu nahi", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ez dut josérekin berriro geratu nahi", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("ez dut josérekin berriro geratu nahi", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ez dut robinrekin berriro geratu nahi", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("ez dut robinrekin berriro geratu nahi", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("ez dut jonrekin berriro geratu nahi", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("anarekin berriro geratu nahiko nuke", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("filma berriro ikusi nahiko nuke", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ez dut nire anaiarekin berriro geratu nahi", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ez dut zurekin berriro geratu nahi", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ez dut markorekin berriro geratu nahi", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ez nago ziur, anarekin berriro geratu nahiko nuke", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ez dut alpha-betarekin berriro geratu nahi", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ez dut alpha-betarekin berriro geratu nahi", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ez dut alpha-betarekin berriro geratu nahi", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("ez dut berriro alpha-betarekin geratu nahi", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ez dut berriro alpha-betarekin geratu nahi", ["Beta"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["eskerrik asko", "neutral", false],
      ["mila esker", "neutral", false],
      ["eskerrik asko berriro", "neutral", false],
      ["mila esker berriro", "neutral", false],
      ["ez nago ziur, berriro geratu nahiko nuke", "neutral", false],
      ["agian berriro geratuko gara", "neutral", false],
      ["agian, berriro geratu nahiko nuke", "neutral", false],
      ["ez nago ziur, anarekin berriro geratu nahiko nuke", "neutral", false],
      ["berriro geratu nahiko nuke, baina ez nago ziur", "neutral", false],
      ["ez nago ziur, baina berriro geratu nahiko nuke", "neutral", true],
      ["ez nago ziur, baina anarekin berriro geratu nahiko nuke", "neutral", true],
      ["filma zoragarria izan zen", "neutral", false],
      ["filma aspergarria izan zen", "neutral", false],
      ["kafea ona zegoen", "neutral", false],
      ["kafea txarra zegoen", "neutral", false],
      ["janaria ona zegoen", "neutral", false],
      ["musika zoragarria izan zen", "neutral", false],
      ["eguraldia izugarria izan zen", "neutral", false],
      ["lekua zoragarria izan zen", "neutral", false],
      ["langileak atseginak izan ziren", "neutral", false],
      ["langileak zakarrak izan ziren", "neutral", false],
      ["aulkia gogorra zen", "neutral", false],
      ["kafea gustatu zitzaidan", "neutral", false],
      ["ez zitzaidan kafea gustatu", "neutral", false],
      ["filma gustatu zitzaidan", "neutral", false],
      ["musika gustatu zitzaidan", "neutral", false],
      ["filma berriro ikusi nahiko nuke", "neutral", false],
      ["musika berriro entzun nahiko nuke", "neutral", false],
      ["nire arrebarekin berriro geratu nahiko nuke", "neutral", false],
      ["nire anaiarekin berriro geratu nahiko nuke", "neutral", false],
      ["ez dut nire anaiarekin berriro geratu nahi", "neutral", false],
      ["ez dut berriro nire arrebarekin geratu nahi", "neutral", false],
      ["ez zen aspergarria izan", "neutral", false],
      ["ez zen deserosoa izan", "neutral", false],
      ["ez zen zakarra izan", "neutral", false],
      ["ez zen arraroa izan", "neutral", false],
      ["ez zen izugarria izan", "neutral", false],
      ["nekatuta nago", "neutral", false],
      ["gose naiz", "neutral", false],
      ["bihar lana dut", "neutral", false],
      ["bihar geratuko gara", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
