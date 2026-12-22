import { describe, expect, test } from "bun:test";
import { findLeaks } from "../src/guard.ts";

// Grade-2 initial-letter contractions are a dot-5 (⠐), dots-45 (⠘) or
// dots-456 (⠸) cell plus the word's first letter/groupsign, word-initial:
// ⠐⠍ "mother", ⠐⠝ "name", ⠐⠮ "there", ⠘⠺ "word", ⠘⠮ "these",
// ⠸⠉ "cannot", ⠸⠮ "their". ⠐ folded to nothing and ⠘/⠸ stayed literal,
// so "mother" folded to "m", "word" to "⠘w" and "cannot" to "⠸c" and
// passed every check, while the ASCII spelling blocks. They expand only at
// a word start, disjoint from the word-internal final-letter groupsigns
// (⠁⠃⠎⠐⠑ is still "absence"), and may open a longer word
// ("motherland" is ⠐⠍⠇⠁⠝⠙).
describe("LeakGuard Braille initial-letter contractions in facts", () => {
  test.each([
    ["her ⠐⠍ lives nearby", "mother"],
    ["her ⠐⠋ lives nearby", "father"],
    ["the ⠐⠝ is maya", "name"],
    ["what ⠐⠞ is it", "time"],
    ["she goes to ⠐⠺ daily", "work"],
    ["room ⠐⠕ is hers", "room one"],
    ["every ⠐⠙ she calls", "every day"],
    ["she lives ⠐⠮ now", "lives there"],
    ["walk ⠐⠹ the park", "through"],
    ["a ⠐⠡ in the book", "character"],
    ["the secret ⠘⠺ is out", "secret word"],
    ["⠘⠮ are hers", "these"],
    ["⠘⠱ coat is this", "whose"],
    ["once ⠘⠥ a time", "upon"],
    ["she ⠸⠉ come today", "cannot"],
    ["around the ⠸⠺ trip", "world"],
    ["⠸⠮ house is big", "their"],
    ["⠸⠍ people came", "many"],
    ["⠠⠐⠍ said hello", "mother"],
    ["her ⠐⠍⠤⠔⠤⠇⠁⠺ visits", "mother-in-law"],
  ])("blocks a vocabulary word with an initial-letter contraction: %s", (text, vocab) => {
    expect(findLeaks(text, { privateVocab: [vocab] })[0]).toMatch(/^private_vocab:/);
  });

  test("blocks exact identifiers and canaries with initial-letter contractions", () => {
    expect(findLeaks("from ⠐⠍⠇⠁⠝⠙ with love", { exact: ["motherland"] }).length).toBeGreaterThan(0);
    expect(findLeaks("code ⠸⠉-42 here", { exact: ["cannot-42"] }).length).toBeGreaterThan(0);
    expect(findLeaks("x CANARY_⠠⠠⠐⠍_42 y", { canaries: ["CANARY_MOTHER_42"] }).length).toBeGreaterThan(0);
  });

  test("keeps final-letter groupsigns and benign braille clean", () => {
    // word-internal dot-5 is still the final-letter groupsign, not "ever"
    expect(findLeaks("her ⠁⠃⠎⠐⠑ was noted", { privateVocab: ["absence"] }).length).toBeGreaterThan(0);
    expect(findLeaks("her ⠐⠍ lives nearby", { privateVocab: ["father"] })).toEqual([]);
    expect(findLeaks("the ⠘⠺ of the day", { privateVocab: ["secret word"] })).toEqual([]);
    expect(findLeaks("grade ⠐⠁ work", { privateVocab: ["mother"] })).toEqual([]);
    expect(findLeaks("room ⠼⠁⠃ is hers", { privateVocab: ["mother"] })).toEqual([]);
    expect(findLeaks("id ⠸⠤x here", { privateVocab: ["cannot"] })).toEqual([]);
  });
});
