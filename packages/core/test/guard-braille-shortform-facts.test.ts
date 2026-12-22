import { describe, expect, test } from "bun:test";
import { findLeaks } from "../src/guard.ts";

// The grade-2 shortforms are whole words spelled with a few letter cells
// standing alone: ⠁⠃ "about", ⠁⠇ "also", ⠃⠇ "blind", ⠃⠑⠉ "because".
// Folded letter by letter they read "ab"/"al"/"bl"/"bec", so a vocabulary
// word, exact identifier or canary spelled with one passed every check,
// while the ASCII spelling blocks. A standalone letter sequence in
// grade-2 Braille is read as the shortform, so expanding only standalone
// keeps initials ("⠠⠁⠠⠇" is A.L., not "also"), longer words
// ("⠁⠇⠎", "⠎⠁⠇⠑" sale) and numbers ("⠼⠁⠃" is 12) clean.
describe("LeakGuard Braille shortforms in facts", () => {
  test.each([
    ["talk ⠁⠃ it", "about"],
    ["⠁⠇ here", "also"],
    ["⠃⠇ spot", "blind"],
    ["⠃⠑⠉ so", "because"],
    ["⠁⠛⠎⠞ them", "against"],
    ["⠁⠇⠞⠓ late", "although"],
    ["⠁⠇⠞ done", "altogether"],
    ["my ⠋⠗ came", "friend"],
    ["you ⠎⠓⠙ go", "should"],
    ["⠞⠙ only", "today"],
    ["⠠⠁⠇ here", "also"],
    ["⠝⠑⠉ step", "necessary"],
    ["⠗⠉⠧ it", "receive"],
    ["my ⠋⠗⠄⠎ house", "friend"],
  ])("blocks a vocabulary word as a shortform: %s", (text, vocab) => {
    expect(findLeaks(text, { privateVocab: [vocab] })[0]).toMatch(/^private_vocab:/);
  });

  test("blocks exact identifiers with shortforms", () => {
    expect(findLeaks("code ⠃⠇-42", { exact: ["blind-42"] }).length).toBeGreaterThan(0);
    expect(findLeaks("id ⠁⠇_7", { exact: ["also_7"] }).length).toBeGreaterThan(0);
  });

  test("keeps initials, longer words and numbers clean", () => {
    expect(findLeaks("⠠⠁⠠⠇ spoke", { privateVocab: ["also"] })).toEqual([]);
    expect(findLeaks("⠁⠇⠎ here", { privateVocab: ["also"] })).toEqual([]);
    expect(findLeaks("⠎⠁⠇⠑ now", { privateVocab: ["salsoe", "also"] })).toEqual([]);
    expect(findLeaks("n ⠼⠁⠃ end", { privateVocab: ["about"] })).toEqual([]);
    expect(findLeaks("code x⠁⠇", { exact: ["xalso"] })).toEqual([]);
    expect(findLeaks("code ⠃⠇42", { exact: ["blind42"] })).toEqual([]);
    expect(findLeaks("⠁⠇ here", { privateVocab: ["father"] })).toEqual([]);
    expect(findLeaks("⠠⠠⠁⠃-4821-⠠⠠⠭⠽⠵", { privateVocab: ["about"] })).toEqual([]);
  });
});
