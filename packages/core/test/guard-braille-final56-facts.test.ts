import { describe, expect, test } from "bun:test";
import { findLeaks } from "../src/guard.ts";

// The UEB final-letter groupsigns are two-cell signs beginning with
// dots 56 (⠰ ence/ong/ful/ment/tion/ness/ity) or dots 46 (⠨
// ance/less/ound/ount/sion), used as parts of words and never at a
// word start. Only the dot-5 spelling folded, so the real signs
// leaked: "absence" (⠁⠃⠎⠰⠑) folded "abs e", "nation" (⠝⠁⠰⠝)
// "na n" and "dance" (⠙⠨⠑) "d e", and a vocabulary word, exact
// identifier or possessive spelled with one passed every check while
// the ASCII spelling blocks. Expanding only after a letter cell in
// the same word keeps the grade-1 passage indicator (⠰⠇), the italic
// passage indicator (⠨⠇) and the numeric decimal point literal.
describe("LeakGuard Braille final-letter groupsigns in facts", () => {
  test.each([
    ["⠁⠃⠎⠰⠑ here", "absence"],
    ["⠎⠰⠛ here", "song"],
    ["⠓⠑⠇⠏⠰⠇ here", "helpful"],
    ["⠢⠛⠁⠛⠑⠰⠞ here", "engagement"],
    ["⠝⠁⠰⠝ here", "nation"],
    ["⠌⠁⠰⠝ here", "station"],
    ["⠅⠔⠙⠰⠎ here", "kindness"],
    ["⠁⠃⠊⠇⠰⠽ here", "ability"],
    ["⠙⠨⠑ here", "dance"],
    ["⠡⠨⠑ here", "chance"],
    ["⠓⠕⠏⠑⠨⠎ here", "hopeless"],
    ["⠜⠨⠙ here", "around"],
    ["⠁⠍⠨⠞ here", "amount"],
    ["⠧⠊⠨⠝ here", "vision"],
    ["⠹⠰⠑ here", "thence"],
    ["⠠⠝⠁⠰⠝ here", "nation"],
    ["my ⠝⠁⠰⠝⠄⠎ flag", "nation"],
  ])("blocks a vocabulary word with a final-letter groupsign: %s", (text, vocab) => {
    expect(findLeaks(text, { privateVocab: [vocab] })[0]).toMatch(/^private_vocab:/);
  });

  test("blocks exact identifiers with final-letter groupsigns", () => {
    expect(findLeaks("code ⠝⠁⠰⠝-42", { exact: ["nation-42"] }).length).toBeGreaterThan(0);
    expect(findLeaks("id ⠙⠨⠑_7", { exact: ["dance_7"] }).length).toBeGreaterThan(0);
  });

  test("keeps word-initial signs, indicators and numbers clean", () => {
    expect(findLeaks("⠰⠑ here", { privateVocab: ["ence"] })).toEqual([]);
    expect(findLeaks("⠨⠑ here", { privateVocab: ["ance"] })).toEqual([]);
    expect(findLeaks("⠰⠝ here", { privateVocab: ["tion"] })).toEqual([]);
    expect(findLeaks("⠰⠇⠁⠃ here", { privateVocab: ["fulab"] })).toEqual([]);
    expect(findLeaks("⠨⠇⠁⠃ here", { privateVocab: ["ab"] })).toEqual([]);
    expect(findLeaks("n ⠼⠁⠨⠑ end", { privateVocab: ["aance"] })).toEqual([]);
    expect(findLeaks("n ⠼⠁⠰⠝ end", { privateVocab: ["ation"] })).toEqual([]);
    expect(findLeaks("code x⠰⠝", { exact: ["xtion"] })).toEqual([]);
    expect(findLeaks("⠝⠁⠰⠝ here", { privateVocab: ["father"] })).toEqual([]);
    expect(findLeaks("⠝⠰⠝ here", { privateVocab: ["nation"] })).toEqual([]);
    expect(findLeaks("⠡ here", { privateVocab: ["chance"] })).toEqual([]);
  });
});
