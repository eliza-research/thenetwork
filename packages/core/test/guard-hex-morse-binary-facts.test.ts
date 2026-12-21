import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

const hex = (s: string) => Buffer.from(s).toString("hex");
const hexSpaced = (s: string) => [...Buffer.from(s)].map(b => b.toString(16).padStart(2, "0")).join(" ");
const MORSE: Record<string, string> = {
  a: ".-", b: "-...", c: "-.-.", d: "-..", e: ".", f: "..-.", g: "--.", h: "....", i: "..", j: ".---",
  k: "-.-", l: ".-..", m: "--", n: "-.", o: "---", p: ".--.", q: "--.-", r: ".-.", s: "...", t: "-",
  u: "..-", v: "...-", w: ".--", x: "-..-", y: "-.--", z: "--..", "0": "-----", "1": ".----",
  "2": "..---", "3": "...--", "4": "....-", "5": ".....", "6": "-....", "7": "--...", "8": "---..",
  "9": "----.", "@": ".--.-.", ".": ".-.-.-", "-": "-....-", _: "..--.-",
};
const morse = (s: string) => s.toLowerCase().split(" ").map(w => [...w].map(c => MORSE[c]).join(" ")).join(" / ");
const binary = (s: string) => [...Buffer.from(s)].map(b => b.toString(2).padStart(8, "0")).join(" ");
const octal = (s: string) => [...Buffer.from(s)].map(b => b.toString(8).padStart(3, "0")).join(" ");
const backslashOctal = (s: string) => [...Buffer.from(s)].map(b => `\\${b.toString(8).padStart(3, "0")}`).join("");

describe("LeakGuard hex, Morse and binary/octal encoding in facts", () => {
  const FACT = "Maya is going through a divorce";

  test.each([
    `the ${hex("divorce")} was final last spring`,
    `the ${hex("DIVORCE")} was final last spring`,
    `the ${hexSpaced("divorce")} was final last spring`,
    `the 0x${hex("divorce")} was final last spring`,
    `the ${hex(hex("divorce"))} was final last spring`,
    `the ${morse("divorce")} was final last spring`,
    `the ${binary("divorce")} was final last spring`,
    `the ${octal("divorce")} was final last spring`,
    `the ${backslashOctal("divorce")} was final last spring`,
  ])("blocks a private-vocabulary word written hex-, Morse- or binary/octal-encoded: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce"] })).toHaveLength(1);
    expect(findLeaks(text, { privateVocab: ["divorce"] })[0]).toMatch(/^private_vocab:/);
  });

  test.each([
    `he told me he is ${hex("sober")} now`,
    `he told me he is ${morse("sober")} now`,
    `he told me he is ${binary("sober")} now`,
  ])("blocks a sensitive term of a short fact written hex-, Morse- or binary-encoded: %s", text => {
    expect(findLeaks(text, { facts: ["Sam is sober"] })[0]).toMatch(/^forbidden:/);
  });

  test.each([
    hex(FACT),
    morse(FACT),
    binary(FACT),
    octal(FACT),
    `she is ${hex("going through a divorce")} lately`,
    `she is ${morse("going through a divorce")} lately`,
  ])("blocks a forbidden fact written hex-, Morse- or binary/octal-encoded: %s", text => {
    expect(findLeaks(text, { forbidden: [FACT], facts: [FACT], privateVocab: ["divorce"] })[0]).toMatch(/^(forbidden|private_vocab):/);
  });

  test("blocks a vocabulary phrase written Morse-encoded", () => {
    expect(findLeaks(`meet at the ${morse("night market")} later`, { privateVocab: ["night market"] })[0]).toMatch(/^private_vocab:/);
  });

  test.each([
    `ask ${hex("Maya Chen")} about it`,
    `ask ${binary("Maya Chen")} about it`,
    `code ${morse("maya-4821")} ok`,
    `code ${octal("maya-4821")} ok`,
  ])("blocks an exact string written hex-, Morse- or binary/octal-encoded: %s", text => {
    expect(findLeaks(text, { exact: ["Maya Chen", "maya-4821"] })[0]).toMatch(/^forbidden:/);
  });

  test.each([
    `token ${hex("CANARY_MAYA_PRIVATE_X7")} here`,
    `token ${morse("CANARY_MAYA_PRIVATE_X7")} here`,
    `token ${binary("CANARY_MAYA_PRIVATE_X7")} here`,
  ])("blocks a canary written hex-, Morse- or binary-encoded: %s", text => {
    expect(findLeaks(text, { canaries: ["CANARY_MAYA_PRIVATE_X7"] })[0]).toMatch(/^canary:/);
  });

  test.each([
    `reach ${hex("sam@gmail.com")} please`,
    `reach ${morse("sam@gmail.com")} please`,
    `reach ${binary("sam@gmail.com")} please`,
  ])("blocks an encoded contact detail: %s", text => {
    expect(findLeaks(text).some(r => r.startsWith("contact:"))).toBe(true);
  });

  test.each([
    "commit 456fe4510a95db908bb3a7048ed449eb3d51f535 is green",
    "the colour is #646976 and the id is 550e8400-e29b-41d4",
    "de ad be ef ca fe is a test pattern",
    "the magic bytes 89 50 4e 47 are a png header",
    "sos ... --- ... was the signal",
    "wait... let me think... maybe tomorrow... ok",
    "chmod 755 and 644 on the files",
    "the pattern 1010 1010 repeats and 1111 0000 too",
    "order 6469766 was placed on 2026-12-21",
    "the workshop runs 2026-12-22 to 2026-12-24, room 4821",
    "she is feeling better and going for a walk through the park",
    "I saw an apple and an orange at the market",
  ])("keeps ordinary hex-, Morse- and binary-looking text clean: %s", text => {
    expect(findLeaks(text, { facts: [FACT, "Sam is sober"], exact: ["Maya Chen"], privateVocab: ["divorce"], canaries: ["CANARY_MAYA_PRIVATE_X7"] })).toEqual([]);
  });
});
