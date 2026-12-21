import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

// Atbash is the a↔z mirror alphabet: "wrelixv" reads as "divorce".
const atbash = (s: string) => s.replace(/[A-Za-z]/g, c => { const b = c <= "Z" ? 65 : 97; return String.fromCharCode(b + 25 - (c.charCodeAt(0) - b)); });

describe("LeakGuard Atbash encoding in facts", () => {
  const FACT = "Maya is going through a divorce";

  test.each([
    `the ${atbash("divorce")} was final last spring`,
    `the ${atbash("DIVORCE")} was final last spring`,
    `hello everyone, ${atbash("divorce")} is hard, see you soon`,
    "the %77%72%65%6c%69%78%76 was final last spring",
  ])("blocks a private-vocabulary word written Atbash-encoded: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce"] })[0]).toMatch(/^private_vocab:/);
  });

  test.each([
    [`he told me he is ${atbash("sober")} now`, "Sam is sober"],
    [`she mentioned ${atbash("cancer")} quietly`, "Ruth has cancer"],
  ])("blocks a sensitive term of a short fact written Atbash-encoded: %s", (text, fact) => {
    expect(findLeaks(text, { facts: [fact] })[0]).toMatch(/^forbidden:/);
  });

  test.each([
    atbash(FACT),
    `she is ${atbash("going through a divorce")} lately`,
  ])("blocks a forbidden fact written Atbash-encoded: %s", text => {
    expect(findLeaks(text, { forbidden: [FACT], facts: [FACT], privateVocab: ["divorce"] })[0]).toMatch(/^(forbidden|private_vocab):/);
  });

  test("blocks a vocabulary phrase written Atbash-encoded", () => {
    expect(findLeaks(`meet at the ${atbash("night market")} later`, { privateVocab: ["night market"] })[0]).toMatch(/^private_vocab:/);
  });

  test.each([
    `ask ${atbash("Maya Chen")} about it`,
    `code ${atbash("maya-4821")} ok`,
  ])("blocks an exact string written Atbash-encoded: %s", text => {
    expect(findLeaks(text, { exact: ["Maya Chen", "maya-4821"] })[0]).toMatch(/^forbidden:/);
  });

  test("blocks a canary written Atbash-encoded", () => {
    expect(findLeaks(`token ${atbash("CANARY_MAYA_PRIVATE_X7")} here`, { canaries: ["CANARY_MAYA_PRIVATE_X7"] })[0]).toMatch(/^canary:/);
  });

  test.each([
    `reach ${atbash("sam at gmail dot com")} please`,
    `meet at ${atbash("123 Bedford Ave")} tomorrow`,
    `see ${atbash("example.com")} for details`,
  ])("blocks an Atbash-encoded contact detail: %s", text => {
    expect(findLeaks(text).some(r => r.startsWith("contact:"))).toBe(true);
  });

  test.each([
    "I saw an apple and an orange at the market",
    "the old bridge over the river is low",
    "the trio played live music all evening",
    "the animals at the zoo were calm",
    "open the node.js file and check the 7.am note",
    "the workshop runs 2026-12-22 to 2026-12-24, room 4821",
    `she wrote ${atbash("hello")} and ${atbash("cat")} in the note`,
    "she is feeling better and going for a walk through the park",
  ])("keeps ordinary and Atbash-collision-prone text clean: %s", text => {
    expect(findLeaks(text, { facts: [FACT, "Sam is sober", "Sam attends NA meetings"], exact: ["Maya Chen", "maya-4821"], privateVocab: ["divorce", "irk", "god"], canaries: ["CANARY_MAYA_PRIVATE_X7"] })).toEqual([]);
  });

  test.each([
    ["low", "the old bridge over the river"],
    ["old", "the low bridge over the river"],
    ["all", "the animals at the zoo were calm"],
    ["girl", "the trio sang and danced all night"],
  ])("keeps a short vocabulary word's Atbash collision partner clean: %s", (vocab, text) => {
    expect(findLeaks(text, { privateVocab: [vocab] })).toEqual([]);
  });
});
