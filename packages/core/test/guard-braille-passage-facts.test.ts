import { describe, expect, test } from "bun:test";
import { findLeaks } from "../src/guard.ts";

// UEB braille: a triple capital sign (⠠⠠⠠) opens a capital passage that
// capitalises every following word until the capital terminator (⠠⠄).
// The reader treated the third sign as a single capital and reset the
// doubled-sign word state at the first space, so a canary shape in a later
// word of the passage folded to lowercase and missed the uppercase shape
// pattern, while the same shape in ASCII capitals blocked.
const B: Record<string, string> = {
  a: "⠁", b: "⠃", c: "⠉", d: "⠙", e: "⠑", f: "⠋", g: "⠛", h: "⠓", i: "⠊", j: "⠚",
  k: "⠅", l: "⠇", m: "⠍", n: "⠝", o: "⠕", p: "⠏", q: "⠟", r: "⠗", s: "⠎", t: "⠞",
  u: "⠥", v: "⠧", w: "⠺", x: "⠭", y: "⠽", z: "⠵",
};
const CAP = "⠠";
const TERM = "⠠⠄";
const br = (w: string) => [...w.toLowerCase()].map(c => B[c]).join("");
const passage = (w: string) => CAP + CAP + CAP + br(w);
const num = (d: string) => "⠼" + [...d].map(ch => B["abcdefghij"[ch === "0" ? 9 : Number(ch) - 1]!]).join("");
const OPTS = {
  privateVocab: ["divorce"],
  exact: ["maya-4821"],
  canaries: ["CANARY_MAYA_PRIVATE_X7"],
  canaryShapes: true,
};

describe("LeakGuard braille capital passage keeps its case across spaces", () => {
  test.each([
    `${passage("ab")} ${br("cd")}-4821-${br("xyz")}`,
    `${passage("ab")} ${br("cd")}⠤${num("4821")}⠤${br("xyz")}`,
    `${passage("see")} ${br("ab")} ${br("cd")}-9911-${br("orchid")}`,
    `${passage("ab")}⠀${br("cd")}-4821-${br("xyz")}`,
    `${passage("note")} ${br("qx")}-9911-${br("orchid")}`,
  ])("blocks a canary shape in a later word of a capital passage: %s", text => {
    expect(findLeaks(text, { canaryShapes: true })).toContain("canary:shape");
  });

  test("still blocks vocabulary inside a capital passage", () => {
    expect(findLeaks(`${passage("going")} ${br("divorce")}`, { privateVocab: ["divorce"] }).length).toBeGreaterThan(0);
  });

  test.each([
    `${passage("warning")} ${br("wet")} ${br("floor")}`,
    `${passage("warning")} ${br("wet")}${TERM} ${br("floor")} ${br("today")}`,
    `${passage("ab")} ${br("cd")}${TERM} ${br("ef")}-4821-${br("xyz")}`,
    `${passage("ab")}${TERM}${br("cd")}-4821-${br("xyz")}`,
    `${CAP}${CAP}${br("warning")} ${br("wet")} ${br("floor")}`,
    `${br("don")}⠄${br("t")} ${br("go")}`,
    `${br("ab")}-4821-${br("xyz")}`,
    "the evening market opens at seven, bring cash",
  ])("allows braille text that is not an uppercase canary shape: %s", text => {
    expect(findLeaks(text, OPTS)).toEqual([]);
  });
});
