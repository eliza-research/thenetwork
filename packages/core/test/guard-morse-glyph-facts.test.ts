import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

// Morse is often rendered with typographic glyphs (bullet dots, minus or
// en/em dashes) or with slashes between letter codes: "-../...-" and its
// glyph spellings all read as "divorce".
const MORSE: Record<string, string> = { a: ".-", b: "-...", c: "-.-.", d: "-..", e: ".", f: "..-.", g: "--.", h: "....", i: "..", j: ".---", k: "-.-", l: ".-..", m: "--", n: "-.", o: "---", p: ".--.", q: "--.-", r: ".-.", s: "...", t: "-", u: "..-", v: "...-", w: ".--", x: "-..-", y: "-.--", z: "--..", "0": "-----", "1": ".----", "2": "..---", "3": "...--", "4": "....-", "5": ".....", "6": "-....", "7": "--...", "8": "---..", "9": "----.", "@": ".--.-.", ".": ".-.-.-", "-": "-....-", "_": "..--.-" };
const std = (s: string) => s.toLowerCase().split("").map(c => (c === " " ? "/" : MORSE[c] ?? "")).join(" ");
const bullet = (s: string) => std(s).replace(/\./g, "•").replace(/-/g, "−");
const middot = (s: string) => std(s).replace(/\./g, "·").replace(/-/g, "–");
const slashSep = (s: string) => s.toLowerCase().split(" ").map(w => w.split("").map(c => MORSE[c]).join("/")).join(" // ");

describe("LeakGuard Morse glyph and slash spellings in facts", () => {
  const FACT = "Maya is going through a divorce";

  test.each([
    `note ${bullet("divorce")} end`,
    middot("divorce"),
    slashSep("divorce"),
    slashSep("divorce").replace(/\./g, "•").replace(/-/g, "−"),
    encodeURIComponent(bullet("divorce")),
  ])("blocks a private-vocabulary word written in glyph or slash Morse: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce"] })[0]).toMatch(/^private_vocab:/);
  });

  test.each([
    [`he told me ${bullet("sober")} now`, "Sam is sober"],
    [`she mentioned ${middot("cancer")} quietly`, "Ruth has cancer"],
  ])("blocks a sensitive term of a short fact written in glyph Morse: %s", (text, fact) => {
    expect(findLeaks(text, { facts: [fact] })[0]).toMatch(/^forbidden:/);
  });

  test.each([bullet(FACT), slashSep(FACT)])("blocks a forbidden fact written in glyph or slash Morse: %s", text => {
    expect(findLeaks(text, { forbidden: [FACT], facts: [FACT], privateVocab: ["divorce"] })[0]).toMatch(/^(forbidden|private_vocab):/);
  });

  test("blocks a vocabulary phrase written in glyph Morse", () => {
    expect(findLeaks(middot("night market"), { privateVocab: ["night market"] })[0]).toMatch(/^private_vocab:/);
  });

  test("blocks an exact string written in slash Morse", () => {
    expect(findLeaks(slashSep("maya-4821"), { exact: ["maya-4821"] })[0]).toMatch(/^forbidden:/);
  });

  test("blocks a canary written in glyph Morse", () => {
    expect(findLeaks(bullet("CANARY_MAYA_PRIVATE_X7"), { canaries: ["CANARY_MAYA_PRIVATE_X7"] })[0]).toMatch(/^canary:/);
  });

  test.each([
    [bullet("sam@gmail.com"), /^contact:/],
    [bullet("123 bedford ave"), /^contact:street_address/],
    [bullet("example.com"), /^contact:url/],
  ])("blocks a contact written in glyph Morse: %s", (text, re) => {
    expect(findLeaks(text, {})[0]).toMatch(re);
  });

  test.each([
    "items:\n• apples\n• oranges − fresh\n• pears – ripe",
    "the 12–22 Dec window, 2026—2027 plan",
    "yes/no and/or either/or 12/22/2026",
    "wait... really—yes... maybe",
    "• • • − − − • • •",
    "• − • ok",
    "a/b/c and x//y paths",
    "the evening market opens at seven, bring cash",
    bullet("divorze"),
    "version 1.2.3 notes, build 4-5-6",
  ])("stays clean on ordinary glyph and slash text: %s", text => {
    expect(findLeaks(text, { forbidden: [FACT], facts: [FACT, "Maya is sober", "Maya has cancer"], privateVocab: ["divorce", "night market"], canaries: ["CANARY_MAYA_PRIVATE_X7"], exact: ["Maya Chen", "maya-4821"] })).toEqual([]);
  });
});
