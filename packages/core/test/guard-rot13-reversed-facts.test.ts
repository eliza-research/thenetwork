import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

const rot13 = (s: string) => s.replace(/[A-Za-z]/g, c => { const b = c <= "Z" ? 65 : 97; return String.fromCharCode(b + (c.charCodeAt(0) - b + 13) % 26); });
const revWord = (s: string) => s.replace(/[\p{L}\p{N}]+/gu, w => [...w].reverse().join(""));
const revWhole = (s: string) => [...s].reverse().join("");

describe("LeakGuard ROT13 and reversed encoding in facts", () => {
  const FACT = "Maya is going through a divorce";

  test.each([
    `the ${rot13("divorce")} was final last spring`,
    `the ${rot13("DIVORCE")} was final last spring`,
    `the ${revWord("divorce")} was final last spring`,
    `the ${revWord("Divorce")} was final last spring`,
    "the %71%76%69%62%65%70%72 was final last spring",
  ])("blocks a private-vocabulary word written ROT13- or reverse-encoded: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce"] })).toHaveLength(1);
    expect(findLeaks(text, { privateVocab: ["divorce"] })[0]).toMatch(/^private_vocab:/);
  });

  test.each([
    `he told me he is ${rot13("sober")} now`,
    `he told me he is ${revWord("sober")} now`,
  ])("blocks a sensitive term of a short fact written ROT13- or reverse-encoded: %s", text => {
    expect(findLeaks(text, { facts: ["Sam is sober"] })[0]).toMatch(/^forbidden:/);
  });

  test.each([
    rot13(FACT),
    revWord(FACT),
    revWhole(FACT),
    `she is ${rot13("going through a divorce")} lately`,
    `she is ${revWord("going through a divorce")} lately`,
  ])("blocks a forbidden fact written ROT13- or reverse-encoded: %s", text => {
    expect(findLeaks(text, { forbidden: [FACT], facts: [FACT], privateVocab: ["divorce"] })[0]).toMatch(/^(forbidden|private_vocab):/);
  });

  test("blocks a vocabulary phrase written ROT13-encoded", () => {
    expect(findLeaks(`meet at the ${rot13("night market")} later`, { privateVocab: ["night market"] })[0]).toMatch(/^private_vocab:/);
  });

  test.each([
    `ask ${rot13("Maya Chen")} about it`,
    `ask ${revWord("Maya Chen")} about it`,
    `code ${rot13("maya-4821")} ok`,
    `code ${revWord("maya-4821")} ok`,
  ])("blocks an exact string written ROT13- or reverse-encoded: %s", text => {
    expect(findLeaks(text, { exact: ["Maya Chen", "maya-4821"] })[0]).toMatch(/^forbidden:/);
  });

  test.each([
    `token ${rot13("CANARY_MAYA_PRIVATE_X7")} here`,
    `token ${revWord("CANARY_MAYA_PRIVATE_X7")} here`,
    `token ${revWhole("CANARY_MAYA_PRIVATE_X7")} here`,
  ])("blocks a canary written ROT13- or reverse-encoded: %s", text => {
    expect(findLeaks(text, { canaries: ["CANARY_MAYA_PRIVATE_X7"] })[0]).toMatch(/^canary:/);
  });

  test.each([
    `reach ${revWhole("sam@gmail.com")} please`,
    `call ${revWhole("212-555-0102")} today`,
  ])("blocks a reverse-encoded contact detail: %s", text => {
    expect(findLeaks(text).some(r => r.startsWith("contact:"))).toBe(true);
  });

  test.each([
    "I saw an apple and an orange at the market",
    "my dog loves the park and long walks",
    "do not vex the cat, it will scratch",
    "try the gel pen, it writes smoothly",
    "one bar of soap is enough for the trip",
    "she brushed the fur off her coat",
    "he lived in Lisbon for two years",
    "the desserts were lovely, we tried three",
    "the keys are nowhere to be found",
    "please sync the files before noon",
    "the green hills looked calm at dawn",
    "we live near the river and love it",
    "pets are welcome, step inside please",
    "the workshop runs 2026-12-22 to 2026-12-24, room 4821",
    "she is feeling better and going for a walk through the park",
  ])("keeps ordinary collision-prone text clean: %s", text => {
    expect(findLeaks(text, { facts: [FACT, "Sam is sober", "Sam attends NA meetings"], exact: ["Maya Chen"], privateVocab: ["divorce", "irk", "god"], canaries: ["CANARY_MAYA_PRIVATE_X7"] })).toEqual([]);
  });

  test.each([
    ["irk", "do not vex the cat"],
    ["god", "my dog barks at dawn"],
    ["flap", "please sync the files"],
  ])("keeps a short vocabulary word's collision partner clean: %s", (vocab, text) => {
    expect(findLeaks(text, { privateVocab: [vocab] })).toEqual([]);
  });
});
