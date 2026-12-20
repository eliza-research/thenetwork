import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Slovenian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "zelo mi je bil všeč", "zelo mi je bila všeč",
      "srečanje je bilo super", "pogovor je bil zanimiv",
      "bilo je zelo lepo", "zelo je prijazen",
      "med nama je bila kemija", "z njo se je bilo lahko pogovarjati",
      "veliko sva se smejala", "lepo sva se imela",
      "imava veliko skupnega", "zelo je prijazna",
      "zelo je zanimiva", "lepo te je bilo spoznati",
      "vse je šlo odlično", "dobro sva se imela",
      "bilo je zabavno", "večer je bil čudovit",
      "zelo je simpatična", "zelo sta prijazna",
      "pogovori so bili zanimivi", "srečanje je bilo prijetno",
      "zelo sem užival", "bil mi je všeč",
      "zelo je smešen",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ni bilo kemije", "nobene kemije ni bilo",
      "nimava nič skupnega", "nimava veliko skupnega",
      "ni moj tip", "ni zame",
      "ni mi bil všeč", "ni mi bila všeč",
      "nisem užival", "srečanje je bilo dolgočasno",
      "pogovor je bil dolgočasen", "zelo je dolgočasen",
      "bilo mi je neprijetno", "bilo je neprijetno",
      "bil je nesramen", "bila je nesramna",
      "bil je hladen", "srečanje je bilo grozno",
      "bilo je grozno", "zelo je čuden",
      "čudno vzdušje", "ni bilo nič posebnega",
      "šlo je zelo slabo", "ni bilo zabavno",
      "neprijetna izkušnja", "bilo je dolgočasno",
      "nisva se ujela", "zelo je čudna",
      "ni bilo prijetno", "kemije ni bilo",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "rad bi se spet srečal", "rada bi se spet srečala",
      "rad bi ga spet videl", "srečajva se spet",
      "upam, da se spet srečava",
      "želim se spet srečati",
      "rad bi se spet srečal z Ano",
      "rada bi se spet srečala z Janom",
      "želim si, da se spet srečava",
      "rad bi to ponovil",
      "srečanje je bilo super, rad bi se spet srečal",
      "rad bi se še enkrat srečal",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "nočem se več srečati", "nočem ga več videti",
      "nočem je več videti",
      "ne želim drugega srečanja",
      "enkrat je dovolj", "nima smisla, da se spet srečava",
      "ne želim se več srečati",
      "nočem  se  več  srečati",
      "ne bi se rad spet srečal",
      "ne bi se rada več srečala",
      "nočem se spet srečati",
      "nočem tega ponoviti",
      "ne želim si, da se spet srečava",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("nočem se več srečati z Ano", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nočem se več srečati z Ano", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("nočem se več srečati z Janom", ["Jan"])).toBe(true);
    expect(againDeclineForCounterpart("ne želim se spet srečati z Ano", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nočem se več srečati z Marijo", ["Marija"])).toBe(true);
    expect(againDeclineForCounterpart("nočem več videti Marije", ["Marija"])).toBe(true);
    expect(againDeclineForCounterpart("nočem več videti Ane", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nočem več videti Ane", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("ne bi se rad spet srečal z Ano", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nočem več videti Jana", ["Jan"])).toBe(true);
    expect(againDeclineForCounterpart("nočem več videti Jana", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("nočem se več srečati z Markom", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("nočem spet videti Marka", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("rad bi se spet srečal z Ano", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("nočem še enkrat pogledati filma", ["Ana"])).toBe(false);
  });

  test("adding ne to želim si flips a repeat request into a decline", () => {
    // Removing just "ne" flips the preference back to a repeat.
    expect(feedbackOf("želim si, da se spet srečava").again).toBe(true);
    expect(feedbackOf("ne želim si, da se spet srečava").again).toBe(false);
    expect(againDeclineForCounterpart("ne želim si, da se spet srečava", [])).toBe(true);
    // Praise before the refusal keeps its positive sentiment.
    const mixed = "srečanje je bilo super, ampak ne želim si, da se spet srečava";
    expect(feedbackOf(mixed).sentiment).toBe("positive");
    expect(feedbackOf(mixed).again).toBe(false);
    expect(againDeclineForCounterpart(mixed, [])).toBe(true);
  });

  test("an s-name decline declines only that counterpart", () => {
    // The preposition is "s" before a voiceless consonant ("s Tino"),
    // and the name must survive instead of falling into the generic
    // decline that would decline anyone.
    expect(againDeclineForCounterpart("nočem se več srečati s Tino", ["Tina"])).toBe(true);
    expect(againDeclineForCounterpart("nočem se več srečati s Tino", ["Maja"])).toBe(false);
    expect(againDeclineForCounterpart("ne bi se rada spet srečala s Tino", ["Tina"])).toBe(true);
    expect(againDeclineForCounterpart("ne bi se rada spet srečala s Tino", ["Maja"])).toBe(false);
    expect(againDeclineForCounterpart("nočem se več srečati z Ano", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nočem se več srečati z Ano", ["Jan"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["hvala še enkrat", "neutral", false],
      ["še enkrat hvala", "neutral", false],
      ["najlepša hvala", "neutral", false],
      ["hvala", "neutral", false],
      ["nisem prepričan, ali bi se rad spet srečal", "neutral", false],
      ["ne vem, ali bi se rad spet srečal", "neutral", false],
      ["nisem prepričana, ali bi se rada spet srečala", "neutral", false],
      ["ne vem, ali se želim spet srečati", "neutral", false],
      ["morda bi se spet srečal", "neutral", false],
      ["ne vem, ali želim to ponoviti", "neutral", false],
      ["Zelo mi je bila všeč hrana.", "neutral", false],
      ["Zelo mi je bila vsec hrana.", "neutral", false],
      ["film mi je bil všeč", "neutral", false],
      ["ni bilo dolgočasno", "neutral", false],
      ["pogovor ni bil dolgočasen", "neutral", false],
      ["ni bil nesramen", "neutral", false],
      ["ni mi bilo neprijetno", "neutral", false],
      ["ni bilo neprijetno", "neutral", false],
      ["film je bil dolgočasen", "neutral", false],
      ["hrana je bila odlična", "neutral", false],
      ["vreme je bilo lepo", "neutral", false],
      ["natakar je bil nesramen", "neutral", false],
      ["rad bi še enkrat pogledal film", "neutral", false],
      ["nočem še enkrat pogledati filma", "neutral", false],
      ["utrujen sem", "neutral", false],
      ["še eno kavo, prosim", "neutral", false],
      ["pride jutri", "neutral", false],
      ["ne vem", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["večerja je bila super", "neutral", false],
      ["srečanje jutri ob sedmih", "neutral", false],
      ["film je bil zanimiv", "neutral", false],
      ["stol je bil neprijeten", "neutral", false],
      ["it was great, hvala", "positive", false],
      ["hrana mi ni bila všeč", "neutral", false],
      ["ni čuden", "neutral", false],
      ["rada bi še enkrat pogledala film", "neutral", false],
      ["ni mi bil všeč film", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
