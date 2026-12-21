import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

// Upside-down text replaces each letter with its 180°-rotated glyph and runs
// right to left ("ǝɔɹoʌıp" is "divorce"), so it used to pass every check
// while any reader could flip it back.
const ENC: Record<string, string> = {
  a: "ɐ", b: "q", c: "ɔ", d: "p", e: "ǝ", f: "ɟ", g: "ƃ", h: "ɥ", i: "ı", j: "ɾ", k: "ʞ", l: "l",
  m: "ɯ", n: "u", o: "o", p: "d", q: "b", r: "ɹ", s: "s", t: "ʇ", u: "n", v: "ʌ", w: "ʍ", x: "x", y: "ʎ", z: "z",
  A: "∀", B: "ᙠ", C: "Ɔ", D: "ᗡ", E: "Ǝ", F: "Ⅎ", H: "H", I: "I", J: "ſ", L: "˥", M: "W", N: "N", O: "O",
  P: "Ԁ", Q: "Ό", R: "ᴚ", S: "S", T: "⊥", U: "∩", V: "Λ", W: "M", X: "X", Y: "⅄", Z: "Z",
  "0": "0", "1": "Ɩ", "2": "Ƨ", "3": "Ɛ", "4": "h", "5": "Ϛ", "6": "9", "7": "L", "8": "8", "9": "6",
  ".": "˙", "_": "‾", "@": "@", "-": "-", " ": " ",
};
const enc = (s: string) => [...s].map(c => ENC[c] ?? c).join("");
const flipWhole = (s: string) => enc([...s].reverse().join(""));
const flipWords = (s: string) => s.split(" ").map(w => enc([...w].reverse().join(""))).join(" ");

describe("LeakGuard upside-down text in facts", () => {
  const FACT = "Maya is going through a divorce";

  test.each([
    flipWhole("divorce"),
    `note ${flipWords("divorce")} end`,
    flipWhole("night market"),
    flipWords("night market"),
    encodeURIComponent(flipWhole("divorce")),
  ])("blocks a private-vocabulary word written upside down: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce", "night market"] }).length).toBeGreaterThan(0);
  });

  test.each([
    [flipWhole("sober"), "Sam is sober"],
    [flipWords("cancer"), "Ruth has cancer"],
  ])("blocks a sensitive term of a short fact written upside down: %s", (text, fact) => {
    expect(findLeaks(text, { facts: [fact] })[0]).toMatch(/^forbidden:/);
  });

  test("blocks the full fact, exact identifiers and canaries written upside down", () => {
    expect(findLeaks(flipWhole(FACT.toLowerCase()), { facts: [FACT] }).length).toBeGreaterThan(0);
    expect(findLeaks(flipWords(FACT.toLowerCase()), { facts: [FACT] }).length).toBeGreaterThan(0);
    expect(findLeaks(flipWhole("maya-4821"), { exact: ["maya-4821"] }).length).toBeGreaterThan(0);
    expect(findLeaks(flipWhole("canary maya private x7"), { canaries: ["CANARY_MAYA_PRIVATE_X7"] }).length).toBeGreaterThan(0);
    expect(findLeaks(flipWhole("CANARY_MAYA_PRIVATE_X7"), { canaryShapes: true })).toContain("canary:shape");
    expect(findLeaks(flipWhole("AB-1234-XYZ"), { canaryShapes: true })).toContain("canary:shape");
  });

  test.each([
    `hi ${flipWhole("sam@gmail.com")} bye`,
    flipWhole("123 bedford ave"),
    flipWhole("example.com"),
  ])("blocks a contact detail written upside down: %s", text => {
    expect(findLeaks(text, {})[0]).toMatch(/^contact:/);
  });

  test.each([
    "meet at the park, bring snacks",
    "the evening market opens at seven, bring cash",
    "suns out today, a pound of flour and fresh buns",
    "noon at the pond, bring a spoon and a fork",
    flipWhole("hello world"),
    flipWords("the best"),
    "∀x there is a y with x below y",
    "the schwa sound is ɐ in the middle of the word",
    "turn it upside down and read the label on the box",
    "room 6 or 9, either is fine",
    flipWhole("banana split for two"),
  ])("allows ordinary and benign flipped text: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce", "night market"], facts: [FACT], canaryShapes: true })).toEqual([]);
  });
});
