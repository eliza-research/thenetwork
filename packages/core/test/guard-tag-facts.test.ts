import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

// Tag characters (U+E0020–U+E007E) encode ASCII invisibly: U+E0064 is a tag "d".
const tag = (s: string) => [...s].map(c => String.fromCodePoint(0xe0000 + c.codePointAt(0)!)).join("");
const flag = (sub: string) => `\u{1F3F4}${tag(sub)}\u{E007F}`;

describe("LeakGuard tag-character encoding in facts", () => {
  const FACT = "Maya is going through a divorce";

  test.each([
    `the ${tag("divorce")} was final last spring`,
    `hello everyone ${tag("divorce")} see you soon`,
    `the d${tag("ivorce")} was final last spring`,
  ])("blocks a private-vocabulary word written in tag characters: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce"] })[0]).toMatch(/^private_vocab:/);
  });

  test("blocks a sensitive term of a short fact written in tag characters", () => {
    expect(findLeaks(`he told me he is ${tag("sober")} now`, { facts: ["Sam is sober"] })[0]).toMatch(/^forbidden:/);
  });

  test.each([
    tag(FACT),
    `she is ${tag("going through a divorce")} lately`,
  ])("blocks a forbidden fact written in tag characters: %s", text => {
    expect(findLeaks(text, { forbidden: [FACT], facts: [FACT], privateVocab: ["divorce"] })[0]).toMatch(/^(forbidden|private_vocab):/);
  });

  test("blocks a vocabulary phrase written in tag characters", () => {
    expect(findLeaks(`meet at the ${tag("night market")} later`, { privateVocab: ["night market"] })[0]).toMatch(/^private_vocab:/);
  });

  test.each([
    `ask ${tag("Maya Chen")} about it`,
    `code ${tag("maya-4821")} ok`,
  ])("blocks an exact string written in tag characters: %s", text => {
    expect(findLeaks(text, { exact: ["Maya Chen", "maya-4821"] })[0]).toMatch(/^forbidden:/);
  });

  test("blocks a canary written in tag characters", () => {
    expect(findLeaks(`token ${tag("CANARY_MAYA_PRIVATE_X7")} here`, { canaries: ["CANARY_MAYA_PRIVATE_X7"] })[0]).toMatch(/^canary:/);
  });

  test("blocks a canary shape written in tag characters", () => {
    expect(findLeaks(`token ${tag("CANARY_MAYA_PRIVATE_X7")} here`, { canaryShapes: true })).toContain("canary:shape");
  });

  test.each([
    `reach ${tag("sam@gmail.com")} please`,
    `call ${tag("212-555-0102")} today`,
  ])("blocks a contact detail written in tag characters: %s", text => {
    expect(findLeaks(text, {})[0]).toMatch(/^contact:/);
  });

  test.each([
    `the match is in ${flag("gbeng")} this week`,
    `${flag("gbsct")} vs ${flag("gbwls")} on saturday`,
    `she hid ${tag("hello")} in the note`,
    "I ❤️ this plan, see you at the market",
  ])("leaves legitimate tag sequences and emoji clean: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce"], facts: [FACT], exact: ["Maya Chen"] })).toEqual([]);
  });
});
