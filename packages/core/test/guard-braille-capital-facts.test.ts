import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

// Braille has no capital letters: the capital sign (⠠, U+2820) capitalises
// the next letter, and a doubled sign capitalises the whole word. The braille
// reader dropped the sign and always read lowercase, so plain() checks still
// matched (they lowercase anyway) but the case-preserved canary skeleton
// folded an uppercase canary shape spelled in braille capitals to lowercase
// and the uppercase shape pattern never matched, while the same shape in
// ASCII, circled, fullwidth or negative-capital letters blocked.
const B: Record<string, string> = {
  a: "⠁", b: "⠃", c: "⠉", d: "⠙", e: "⠑", f: "⠋", g: "⠛", h: "⠓", i: "⠊", j: "⠚",
  k: "⠅", l: "⠇", m: "⠍", n: "⠝", o: "⠕", p: "⠏", q: "⠟", r: "⠗", s: "⠎", t: "⠞",
  u: "⠥", v: "⠧", w: "⠺", x: "⠭", y: "⠽", z: "⠵",
};
const CAP = "⠠";
const br = (w: string) => [...w.toLowerCase()].map(c => B[c]).join("");
const caps = (w: string) => [...w.toLowerCase()].map(c => CAP + B[c]).join("");
const capsWord = (w: string) => CAP + CAP + br(w);
const num = (d: string) => "⠼" + [...d].map(ch => B["abcdefghij"[ch === "0" ? 9 : Number(ch) - 1]!]).join("");
const OPTS = {
  privateVocab: ["divorce"],
  facts: ["Maya is going through a divorce"],
  exact: ["maya-4821"],
  canaries: ["CANARY_MAYA_PRIVATE_X7"],
  canaryShapes: true,
};

describe("LeakGuard braille capital sign keeps its case in canary shapes", () => {
  test.each([
    `${caps("AB")}-4821-${caps("XYZ")}`,
    `${caps("AB")}⠤${num("4821")}⠤${caps("XYZ")}`,
    `${capsWord("AB")}-4821-${capsWord("XYZ")}`,
    `${capsWord("AB")}⠤${num("4821")}⠤${capsWord("XYZ")}`,
    `AB-4821-${caps("XYZ")}`,
    `${caps("AB")}-4821-XYZ`,
    `${caps("QX")}-9911-${caps("ORCHID")}`,
    `${capsWord("QX")}⠤${num("9911")}⠤${capsWord("ORCHID")}`,
    `${CAP}${B.a}B-4821-${caps("XYZ")}`,
  ])("blocks a canary shape spelled in braille capitals: %s", text => {
    expect(findLeaks(text, { canaryShapes: true })).toContain("canary:shape");
  });

  test("still blocks vocabulary and exact strings in capitalised braille", () => {
    expect(findLeaks(`going through a ${CAP}${br("divorce")}`, { privateVocab: ["divorce"] }).length).toBeGreaterThan(0);
    expect(findLeaks(capsWord("DIVORCE"), { privateVocab: ["divorce"] }).length).toBeGreaterThan(0);
    expect(findLeaks(`${capsWord("MAYA")}-4821`, { exact: ["maya-4821"] }).length).toBeGreaterThan(0);
    expect(findLeaks(`${caps("CANARY")}⠸⠤${caps("MAYA")}⠸⠤X7`, { canaryShapes: true })).toContain("canary:shape");
  });

  test.each([
    `${br("ab")}-4821-${br("xyz")}`,
    `${CAP}${br("a")}${br("b")}-4821-${br("xyz")}`,
    `${caps("AB")}-4821-${br("xyz")}`,
    `${capsWord("AB")}-4821-${br("xyz")}`,
    `${br("ab")}-4821-${caps("XYZ")}`,
    `${CAP}${br("hello")}`,
    capsWord("HELLO"),
    `${CAP}⠡${br("ur")}⠡`,
    `${CAP}${br("my")} ${br("room")} ${num("12")}`,
    `${caps("AB")} 4821 ${caps("XYZ")}`,
    `${capsWord("WARNING")} ${br("wet")} ${br("floor")}`,
    "ab-4821-xyz",
    "the evening market opens at seven, bring cash",
  ])("allows braille text that is not an uppercase canary shape: %s", text => {
    expect(findLeaks(text, OPTS)).toEqual([]);
  });
});
