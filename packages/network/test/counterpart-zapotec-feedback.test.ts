import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Zapotec counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "nabé sicarú", "sicarú",
      "guca sicarú",
      "nabé racaladxe'",
      "guca nabé sicarú",
      "sicarú bidxaaga' laa",
      "nagueenda guini' ne laa",
      "nabé nagueenda guini' ne laa",
      "nayeche'",
      "nabé nayeche'",
      "laa sicarú", "laa nabé sicarú",
      "guca nayeche'",
      "nabé sicarú, nabé racaladxe'",
      "sicarú bidxaaga' laa, nagueenda guini' ne laa",
      "nabé racaladxe', nayeche'",
      "laa sicarú, sicarú bidxaaga' laa",
      "sicarú, guca nabé sicarú",
      "guca sicarú, nabé nayeche'",
      "nagueenda guini' ne laa, nabé racaladxe'",
      "laa nabé sicarú, nayeche'",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "qué ridxaaga' di' laa",
      "gasti' guendaracala'dxi",
      "qué nagueenda di' guini' ne laa",
      "qué guca di' sicarú",
      "qué racaladxe' di' laa",
      "qué racaladxe' di'",
      "laa ridxa",
      "laa nabé ridxa", "guca nagana",
      "nabé nagana",
      "nagana",
      "nabé guendaruunda", "guca xcuenda",
      "guca guendaruunda",
      "qué guca di' nagueenda",
      "qué guca di' nayeche'",
      "qué guca di' sicarú, nagana",
      "qué ridxaaga' di' laa, qué nagueenda di' guini' ne laa",
      "nabé guendaruunda, nagana",
      "laa ridxa, qué racaladxe' di'",
      "guca xcuenda, gasti' guendaracala'dxi",
      "guca nagana, qué ridxaaga' di' laa",
      "qué guca di' nayeche', qué racaladxe' di' laa",
      "nagana, qué nagueenda di' guini' ne laa",
      "laa nabé ridxa, qué racaladxe' di'",
      "guca nagana, qué racaladxe' di' laa",
      "guca xcuenda, qué nagueenda di' guini' ne laa",
      "guca guendaruunda, qué racaladxe' di'",
      "nabé nagana, qué racaladxe' di' laa",
      "nabé guendaruunda, qué ridxaaga' di' laa",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "racaladxe' guidxaaga' sti biaje",
      "racaladxe' guidxaaga'",
      "racaladxe' guidxaaga' ana sti biaje",
      "racaladxe' guidxaaga' ana marie sti biaje",
      "racaladxe' guini' ne ana sti biaje",
      "racaladxe' guini' ne ana marie sti biaje",
      "racaladxe' guini' sti biaje",
      "racaladxe' guidxaaga' alpha-beta sti biaje",
      "nabé sicarú, racaladxe' guidxaaga'",
      "racaladxe' guidxaaga' marko sti biaje",
      "racaladxe' guini' ne marko sti biaje",
      "qué nanna di', peru racaladxe' guidxaaga' sti biaje",
      "diuxquixepe', racaladxe' guidxaaga' sti biaje",
      "racaladxe' guidxaaga' ana guixhe' sti biaje",
      "sti biaje racaladxe'",
      "guca sicarú, racaladxe' guidxaaga' sti biaje",
      "sicarú bidxaaga' laa, racaladxe' guidxaaga'",
      "racaladxe' guidxaaga' josé sti biaje",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "qué racaladxe' di' guidxaaga' sti biaje",
      "qué racaladxe' di' guidxaaga'",
      "qué racaladxe' di' guini' sti biaje",
      "gasti' sti biaje", "sti biaje qué racaladxe' di'",
      "qué  racaladxe' di' guidxaaga' sti biaje",
      "nabé sicarú, peru qué racaladxe' di' guidxaaga'",
      "qué racaladxe' di' guidxaaga' guixhe' sti biaje",
      "qué  racaladxe' di' guini' sti biaje",
      "nabé sicarú, peru qué racaladxe' di' guidxaaga' sti biaje",
      "qué ridxaaga' di' laa, qué racaladxe' di' guidxaaga'",
      "qué racaladxe' di' guidxaaga' sti biaje guixhe'",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' ana sti biaje", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' ana sti biaje", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' marko sti biaje", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("qué racaladxe' di' guini' ne ana sti biaje", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' ana marie sti biaje", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("qué racaladxe' di' guini' ne ana marie sti biaje", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("qué racaladxe' di' guini' ne ana marie sti biaje", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("qué racaladxe' di' guini' ne marko sti biaje", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("qué racaladxe' di' guini' ne ana sti biaje", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' josé sti biaje", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' josé sti biaje", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' jose\u0301 sti biaje", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' robin sti biaje", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' robin sti biaje", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' jon sti biaje", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("racaladxe' guidxaaga' ana sti biaje", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' cine sti biaje", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' bizana sti biaje", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' sti biaje", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' marko sti biaje", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("qué nanna di', racaladxe' guidxaaga' ana sti biaje", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' alpha-beta sti biaje", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' alpha-beta sti biaje", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' alpha-beta sti biaje", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("qué racaladxe' di' guini' ne alpha-beta sti biaje", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("qué racaladxe' di' guini' ne alpha-beta sti biaje", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("qué  racaladxe' di' guidxaaga' ana sti biaje", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("qué racaladxe' di' guini' ne bizana sti biaje", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' ana sti biaje", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' ana marie sti biaje", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' bicu' sti biaje", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("qué racaladxe' di' guidxaaga' ana guixhe' sti biaje", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["diuxquixepe'", "neutral", false],
      ["diuxquixepe' sti biaje", "neutral", false],
      ["diuxquixepe', nabé sicarú", "positive", false],
      ["qué nanna di', racaladxe' guidxaaga' sti biaje", "neutral", false],
      ["zandaca racaladxe' guidxaaga'", "neutral", false],
      ["qué nanna di', racaladxe' guidxaaga' ana sti biaje", "neutral", false],
      ["racaladxe' guidxaaga' sti biaje, peru qué nanna di'", "neutral", false],
      ["qué nanna di', peru racaladxe' guidxaaga' sti biaje", "neutral", true],
      ["qué nanna di', peru racaladxe' guidxaaga' ana sti biaje", "neutral", true],
      ["cine sicarú", "neutral", false],
      ["cine nagana", "neutral", false],
      ["cine nabé sicarú", "neutral", false],
      ["café sicarú", "neutral", false],
      ["café nagana", "neutral", false],
      ["guendaró nabé sicarú", "neutral", false],
      ["guendaró nagana", "neutral", false],
      ["guendaruunda sicarú", "neutral", false],
      ["nisaguie nagana", "neutral", false],
      ["yoo sicarú", "neutral", false],
      ["binni yoo sicarú", "neutral", false],
      ["binni yoo nagana", "neutral", false],
      ["guendaruunda nagana", "neutral", false],
      ["racaladxe' café", "neutral", false],
      ["racaladxe' cine", "neutral", false],
      ["racaladxe' guendaruunda", "neutral", false],
      ["qué racaladxe' di' café", "neutral", false],
      ["qué racaladxe' di' guendaruunda", "neutral", false],
      ["qué racaladxe' di' guendaró", "neutral", false],
      ["racaladxe' guidxaaga' cine sti biaje", "neutral", false],
      ["racaladxe' guini' ne guendaruunda sti biaje", "neutral", false],
      ["racaladxe' guidxaaga' bizana sti biaje", "neutral", false],
      ["racaladxe' guidxaaga' bicu' sti biaje", "neutral", false],
      ["qué racaladxe' di' guidxaaga' bizana sti biaje", "neutral", false],
      ["qué racaladxe' di' guini' ne bizana sti biaje", "neutral", false],
      ["qué guca di' nagana", "neutral", false],
      ["laa qué ridxa di'", "neutral", false],
      ["guixhe' zuni' dxiiña'", "neutral", false],
      ["guixhe' ziaa' yoo", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
