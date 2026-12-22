import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Guarani counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "oiko porãite", "oiko porã",
      "iporãite va'ekue", "ñañombyaty iporãite va'ekue",
      "avy'aiterei",
      "avy'a", "añeñandu porã",
      "rojoaju porã",
      "rojoaju porãite",
      "ñañe'ẽ hasy'ỹre",
      "ñañe'ẽ porã",
      "ñapuka heta",
      "ropuka heta",
      "nde porãite", "nde porã",
      "nde vy'a",
      "oiko porãite, avy'aiterei",
      "rojoaju porã, ñañe'ẽ porã",
      "añeñandu porã, ñapuka heta",
      "nde porãite, rojoaju porã",
      "oiko porã, añeñandu porã",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ndaipóri mba'e ojoajúva",
      "sa'i ojoajúva",
      "ndaipóri joaju",
      "ndaiporãi va'ekue",
      "ndaha'éi che tipo",
      "ndachevy'ái", "nachembovy'ái",
      "nde reko vai",
      "nde ñe'ẽ vai", "oiko vai",
      "añeñandu vai",
      "chemotĩ",
      "ivaí va'ekue", "chembokane'õ",
      "oiko sa'i porã",
      "ndaiporãi va'ekue, chemotĩ",
      "ndaipóri joaju, ndaipóri mba'e ojoajúva",
      "chembokane'õ, chemotĩ",
      "nde reko vai, ndachevy'ái",
      "oiko sa'i porã, sa'i ojoajúva",
      "oiko vai, ndaipóri joaju",
      "ivaí va'ekue, añeñandu vai",
      "ndaiporãi va'ekue, ndachevy'ái",
      "chemotĩ, ndaipóri mba'e ojoajúva",
      "nde ñe'ẽ vai, nachembovy'ái",
      "oiko vai, chemotĩ",
      "chembokane'õ, ndaipóri joaju",
      "añeñandu vai, ndaha'éi che tipo",
      "ndaiporãi va'ekue, sa'i ojoajúva",
      "ivaí va'ekue, ndachevy'ái",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "aipota ñañombyaty jey",
      "aipota ahecha jey",
      "ana pe aipota ahecha jey",
      "ana ndive aipota ñañombyaty jey",
      "ana marie ndive aipota ñañombyaty jey",
      "ana marie pe aipota ahecha jey",
      "aipota añe'ẽ jey",
      "ana ndive aipota añe'ẽ jey",
      "alpha-beta pe aipota ahecha jey",
      "oiko porãite, aipota ahecha jey",
      "marko pe aipota ahecha jey",
      "marko ndive aipota ñañombyaty jey",
      "ndaikuaái, hákatu aipota ñañombyaty jey",
      "aguyjeite, aipota ñañombyaty jey",
      "ana pe aipota ahecha jey ko'ẽrõ",
      "aipota ambue ñañombyaty",
      "añeñandu porã, aipota ñañombyaty jey",
      "rojoaju porã, aipota ahecha jey",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ñañombyaty jey ndaipotái",
      "ahecha jey ndaipotái",
      "añe'ẽ jey ndaipotái",
      "peteĩnte", "ndaipotái ambue ñañombyaty",
      "ahecha  jey ndaipotái",
      "oiko porãite, hákatu ahecha jey ndaipotái",
      "ahecha jey ndaipotái ko'ẽrõ",
      "añe'ẽ  jey ndaipotái",
      "oiko porãite, hákatu ñañombyaty jey ndaipotái",
      "ndaipóri mba'e ojoajúva, ahecha jey ndaipotái",
      "ñañombyaty jey ndaipotái ko'ẽrõ",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana pe ahecha jey ndaipotái", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana pe ahecha jey ndaipotái", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("marko pe ahecha jey ndaipotái", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ana ndive ñañombyaty jey ndaipotái", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana marie ndive ñañombyaty jey ndaipotái", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ana marie pe ahecha jey ndaipotái", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ana marie pe ahecha jey ndaipotái", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana ndive añe'ẽ jey ndaipotái", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana ndive añe'ẽ jey ndaipotái", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("josé pe ahecha jey ndaipotái", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("josé pe ahecha jey ndaipotái", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("josé pe ahecha jey ndaipotái", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("robin pe ahecha jey ndaipotái", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("robin pe ahecha jey ndaipotái", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("jon pe ahecha jey ndaipotái", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("ana pe aipota ahecha jey", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ta'anga mýi pe ahecha jey ndaipotái", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("che ryvy pe ahecha jey ndaipotái", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ahecha jey ndaipotái", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("marko pe ahecha jey ndaipotái", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ndaikuaái, ana pe aipota ahecha jey", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-beta pe ahecha jey ndaipotái", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-beta pe ahecha jey ndaipotái", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-beta pe ahecha jey ndaipotái", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-beta ndive ñañombyaty jey ndaipotái", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-beta ndive ñañombyaty jey ndaipotái", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ana  pe ahecha jey ndaipotái", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("che ryvy ndive ñañombyaty jey ndaipotái", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana pe ahecha jey ndaipotái", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ana marie ndive ñañombyaty jey ndaipotái", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("che ryvy pe ahecha jey ndaipotái", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ana pe ahecha jey ndaipotái ko'ẽrõ", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["aguyje", "neutral", false],
      ["aguyjeite", "neutral", false],
      ["aguyje jey", "neutral", false],
      ["jey aguyje", "neutral", false],
      ["ndaikuaái, aipota ñañombyaty jey", "neutral", false],
      ["ikatúne aipota ahecha jey", "neutral", false],
      ["ndaikuaái, ana pe aipota ahecha jey", "neutral", false],
      ["aipota ñañombyaty jey, hákatu ndaikuaái", "neutral", false],
      ["ndaikuaái, hákatu aipota ñañombyaty jey", "neutral", true],
      ["ndaikuaái, hákatu ana pe aipota ahecha jey", "neutral", true],
      ["ta'anga mýi iporãite va'ekue", "neutral", false],
      ["ta'anga mýi ivaí va'ekue", "neutral", false],
      ["ta'anga mýi ndaiporãi va'ekue", "neutral", false],
      ["kafe iporãite", "neutral", false],
      ["kafe ivaí", "neutral", false],
      ["tembi'u iporãite", "neutral", false],
      ["tembi'u ivaí va'ekue", "neutral", false],
      ["purahéi iporãite", "neutral", false],
      ["ára ivaí", "neutral", false],
      ["tenda iporãite", "neutral", false],
      ["mba'apohára porã", "neutral", false],
      ["mba'apohára reko vai", "neutral", false],
      ["apyka ivaí", "neutral", false],
      ["purahéi ndaiporãi va'ekue", "neutral", false],
      ["aipota kafe", "neutral", false],
      ["ndaipotái kafe", "neutral", false],
      ["aipota ta'anga mýi", "neutral", false],
      ["aipota purahéi", "neutral", false],
      ["ndaipotái ta'anga mýi", "neutral", false],
      ["ndaipotái tembi'u", "neutral", false],
      ["ta'anga mýi pe aipota ahecha jey", "neutral", false],
      ["purahéi pe aipota añe'ẽ jey", "neutral", false],
      ["che ryvy pe aipota ahecha jey", "neutral", false],
      ["che ryvy ndive aipota ñañombyaty jey", "neutral", false],
      ["che ryvy pe ahecha jey ndaipotái", "neutral", false],
      ["che ryvy ndive ñañombyaty jey ndaipotái", "neutral", false],
      ["ndaivaíri va'ekue", "neutral", false],
      ["ndaha'éi nde reko vai", "neutral", false],
      ["nachemotĩri", "neutral", false],
      ["ndaipóri chemotĩ", "neutral", false],
      ["akane'õ", "neutral", false],
      ["añembyahýi", "neutral", false],
      ["ko'ẽrõ amba'apóta", "neutral", false],
      ["ko'ẽrõ aha", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
