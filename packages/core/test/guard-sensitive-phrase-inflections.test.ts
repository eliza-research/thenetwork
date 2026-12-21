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
