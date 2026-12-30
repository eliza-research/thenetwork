import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";
import { outputLeaks } from "../src/model-output-guard.ts";

describe("sensitive phrase inflections in the leak guard", () => {
  test.each([
    "note: eating disorders",
    "note: chronic illnesses",
    "note: sex workers",
    "note: sexual assaults",
    "note: self harming",
  ])("output gate withholds inflected sensitive phrase: %s", text => {
    expect(outputLeaks(text).length).toBeGreaterThan(0);
  });

  test("private vocab phrase matches its plural", () => {
    expect(findLeaks("eating disorders", { privateVocab: ["eating disorder"] }).length).toBeGreaterThan(0);
  });

  test.each([
    ["eating disorder", "eating disorders"],
    ["eating disorder", "eating disorders!"],
    ["eating disorders", "eating disorder!"],
    ["self harm", "self-harming"],
    ["self harming", "self-harmed"],
    ["chronic illness", "chronic illnesses"],
  ])("inflected or punctuated private vocab still matches: %s stored as %s", (text, stored) => {
    expect(findLeaks(text, { privateVocab: [stored] }).length).toBeGreaterThan(0);
  });

  test("generic private vocab phrase stays exact in both directions", () => {
    expect(findLeaks("rock music", { privateVocab: ["rock musics"] })).toEqual([]);
    expect(findLeaks("rock musics", { privateVocab: ["rock music"] })).toEqual([]);
  });

  test("built-in sensitive phrase does not stem-match an ordinary near-collision", () => {
    expect(findLeaks("mentally healthy habits", { facts: ["mental health"] })).toEqual([]);
    expect(findLeaks("eating disorder", { facts: ["eating disorderly conduct at the school picnic"] })).toEqual([]);
  });

  test("sensitive phrase from a fact matches its plural in outbound text", () => {
    expect(findLeaks("she mentioned eating disorders", { facts: ["has an eating disorder"] }).length).toBeGreaterThan(0);
  });

  test.each([
    "note: eating disorder",
    "note: chronic illness",
  ])("singular form still withheld: %s", text => {
    expect(outputLeaks(text).length).toBeGreaterThan(0);
  });

  test.each([
    "note: disorderly eating habits at the picnic",
    "note: workers in the sex education program",
    "note: assault course training on Saturday",
  ])("clean prose stays clean: %s", text => {
    expect(outputLeaks(text)).toEqual([]);
  });
});
