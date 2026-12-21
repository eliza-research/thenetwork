import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

const B: Record<string, string> = {
  a: "⠁", b: "⠃", c: "⠉", d: "⠙", e: "⠑", f: "⠋", g: "⠛", h: "⠓", i: "⠊", j: "⠚",
  k: "⠅", l: "⠇", m: "⠍", n: "⠝", o: "⠕", p: "⠏", q: "⠟", r: "⠗", s: "⠎", t: "⠞",
  u: "⠥", v: "⠧", w: "⠺", x: "⠭", y: "⠽", z: "⠵",
  "1": "⠼⠁", "2": "⠼⠃", "3": "⠼⠉", "4": "⠼⠙", "5": "⠼⠑", "6": "⠼⠋", "7": "⠼⠛", "8": "⠼⠓", "9": "⠼⠊", "0": "⠼⠚",
  " ": "⠀", ".": "⠲", ",": "⠂", "-": "⠤", "'": "⠄", "@": "⠈⠁", "_": "⠸⠤",
};
const br = (s: string) => [...s.toLowerCase()].map(c => B[c] ?? c).join("");

describe("LeakGuard Braille encoding in facts", () => {
  const FACT = "Maya is going through a divorce";

  test.each([
    `the ${br("divorce")} was final last spring`,
    `the ⠠${br("divorce")} was final last spring`,
    "the ⠙ivorce was final last spring",
    `⠮ ${br("divorce")} was final last spring`,
  ])("blocks a private-vocabulary word written in Braille: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce"] })[0]).toMatch(/^private_vocab:/);
  });

  test("blocks a sensitive term of a short fact written in Braille", () => {
    expect(findLeaks(`he told me he is ${br("sober")} now`, { facts: ["Sam is sober"] })[0]).toMatch(/^forbidden:/);
  });

  test.each([
    br(FACT),
    `she is ${br("going through a divorce")} lately`,
  ])("blocks a forbidden fact written in Braille: %s", text => {
    expect(findLeaks(text, { forbidden: [FACT], facts: [FACT], privateVocab: ["divorce"] })[0]).toMatch(/^(forbidden|private_vocab):/);
  });

  test("blocks a vocabulary phrase written in Braille", () => {
    expect(findLeaks(`meet at the ${br("night market")} later`, { privateVocab: ["night market"] })[0]).toMatch(/^private_vocab:/);
  });

  test.each([
    `ask ${br("maya chen")} about it`,
    `code ${br("maya-4821")} ok`,
  ])("blocks an exact string written in Braille: %s", text => {
    expect(findLeaks(text, { exact: ["Maya Chen", "maya-4821"] })[0]).toMatch(/^forbidden:/);
  });

  test("blocks a canary written in Braille", () => {
    expect(findLeaks(`token ${br("canary_maya_private_x7")} here`, { canaries: ["CANARY_MAYA_PRIVATE_X7"] })[0]).toMatch(/^canary:/);
    expect(findLeaks(`token ${br("canary_maya_private_x7")} here`, { canaryShapes: true })).toContain("canary:shape");
  });

  test.each([
    `reach ${br("sam@gmail.com")} please`,
    `call ${br("212-555-0102")} today`,
  ])("blocks a Braille-encoded contact detail: %s", text => {
    expect(findLeaks(text).some(r => r.startsWith("contact:"))).toBe(true);
  });

  test.each([
    "braille letters: ⠁⠃⠉⠙⠑⠋⠛⠓⠊⠚⠅⠇⠍⠝⠕⠏⠟⠗⠎⠞⠥⠧⠺⠭⠽⠵",
    `she typed ${br("hello")} in braille class`,
    "pattern ⣿⣿⣿ and ⠿⠿⠿ decoration",
    `room ${br("204")} is booked`,
    "⠞⠓⠑ ⠟⠥⠊⠉⠅ ⠃⠗⠕⠺⠝ ⠋⠕⠭",
    "I saw an apple and an orange at the market",
  ])("keeps honest Braille and prose clean: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce"], facts: [FACT], exact: ["Maya Chen"] })).toEqual([]);
  });
});
