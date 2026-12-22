import { describe, expect, test } from "bun:test";
import { findLeaks } from "../src/guard.ts";

// Alphabetic wordsigns: a lone letter cell standing alone reads a whole
// word (⠃ but, ⠏ people, ⠅ knowledge). Folded as its letter, "people"
// (⠏) folded to "p", so a vocabulary word, exact identifier ("⠏-42")
// or possessive ("⠏⠄⠎" people's) passed every check while the ASCII
// spelling blocks. Expand only standalone, like the strong/lower
// wordsigns: longer words keep their letters ("⠏⠁⠗⠅" park), a grade-1
// indicator ("⠰⠏-42" is p-42) or a typeform symbol indicator
// ("⠨⠆⠏" italic p) keeps the letter reading, and a typeform word
// indicator ("⠨⠂⠏") still marks the word.
describe("LeakGuard Braille alphabetic wordsigns in facts", () => {
  test.each([
    ["⠃ it", "but"], ["⠉ it", "can"], ["⠙ it", "do"], ["⠑ it", "every"],
    ["⠋ it", "from"], ["⠛ it", "go"], ["⠓ it", "have"], ["⠚ it", "just"],
    ["⠅ it", "knowledge"], ["⠇ it", "like"], ["⠍ it", "more"], ["⠝ it", "not"],
    ["⠏ it", "people"], ["⠟ it", "quite"], ["⠗ it", "rather"], ["⠎ it", "so"],
    ["⠞ it", "that"], ["⠥ it", "us"], ["⠧ it", "very"], ["⠺ it", "will"],
    ["⠭ it", "it"], ["⠽ it", "you"], ["⠵ it", "as"],
    ["⠠⠏ it", "people"], ["⠏⠄⠎ it", "people"],
    ["⠨⠂⠏ it", "people"], ["⠨⠶⠏ it", "people"],
  ])("blocks a vocabulary word spelled as an alphabetic wordsign: %s", (text, vocab) => {
    expect(findLeaks(text, { privateVocab: [vocab] })[0]).toMatch(/^private_vocab:/);
  });

  test("blocks exact identifiers spelled with alphabetic wordsigns", () => {
    expect(findLeaks("code ⠏-42", { exact: ["people-42"] }).length).toBeGreaterThan(0);
    expect(findLeaks("code ⠅_7", { exact: ["knowledge_7"] }).length).toBeGreaterThan(0);
  });

  test("keeps letters, longer words and numbers clean", () => {
    expect(findLeaks("code ⠰⠏-42", { exact: ["people-42"] })).toEqual([]);
    expect(findLeaks("⠏⠁⠗⠅ it", { privateVocab: ["people"] })).toEqual([]);
    expect(findLeaks("⠁⠏ it", { privateVocab: ["people"] })).toEqual([]);
    expect(findLeaks("⠼⠏ it", { privateVocab: ["people"] })).toEqual([]);
    expect(findLeaks("⠏ it", { privateVocab: ["father"] })).toEqual([]);
    expect(findLeaks("⠠⠠⠁⠃-4821 it", { privateVocab: ["about"] })).toEqual([]);
    expect(findLeaks("⠙⠊⠧⠕⠗⠉⠑ it", { privateVocab: ["divorce"] }).length).toBeGreaterThan(0);
  });
});
