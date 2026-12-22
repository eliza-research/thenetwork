import { describe, expect, test } from "bun:test";
import { findLeaks } from "../src/guard.ts";

// Grade-2 final-letter groupsigns are a dot-5 cell (⠐) plus one more cell,
// word-internal: ence (⠐⠑), ong (⠐⠛), ful (⠐⠇), ess (⠐⠎), ment (⠐⠞),
// tion (⠐⠝), ness (⠐⠻), ity (⠐⠽). ⠐ folded to nothing and the second
// cell read as its plain letter, so "absence" (⠁⠃⠎⠐⠑) folded to "abse"
// and "engagement" to "engaget" and passed every check, while the ASCII
// spelling blocks. The same dot-5 sequences at a word start are different
// contractions (⠐⠑ alone is "ever", ⠐⠝ is "name"), so they expand only
// after a letter cell in the same word. In numeric mode the decimal point
// is ⠨ and a thousands comma (⠂) does not end the number; both broke
// numeric mode, so "1,042.5" (⠼⠁⠂⠚⠙⠃⠨⠑) folded to "1 jdb e".
describe("LeakGuard Braille final-letter groupsigns in facts", () => {
  test.each([
    ["her ⠁⠃⠎⠐⠑ was noted", "absence"],
    ["the ⠢⠛⠁⠛⠑⠐⠞ leaked", "engagement"],
    ["a ⠉⠕⠝⠋⠐⠎⠊⠕⠝ leaked", "confession"],
    ["the ⠞⠻⠍⠔⠁⠐⠝ leaked", "termination"],
    ["the ⠙⠜⠅⠐⠻ leaked", "darkness"],
    ["a ⠃⠑⠁⠥⠞⠊⠐⠇ file", "beautiful"],
    ["the ⠇⠐⠛⠬ leaked", "longing"],
    ["her ⠊⠙⠢⠞⠐⠽ leaked", "identity"],
  ])("blocks a vocabulary word with a final-letter groupsign: %s", (text, vocab) => {
    expect(findLeaks(text, { privateVocab: [vocab] })[0]).toMatch(/^private_vocab:/);
  });

  test("blocks exact identifiers and canaries with groupsigns", () => {
    expect(findLeaks("id ⠢⠛⠁⠛⠑⠐⠞⠤⠼⠙⠓⠃⠁ ok", { exact: ["engagement-4821"] }).length).toBeGreaterThan(0);
    expect(findLeaks("x ⠠⠠⠉⠁⠝⠁⠗⠽⠸⠤⠢⠛⠁⠛⠑⠐⠞⠸⠤X7 y", { canaries: ["CANARY_ENGAGEMENT_X7"] }).length).toBeGreaterThan(0);
  });

  test("blocks numeric decimal points and thousands commas", () => {
    expect(findLeaks("id maya-⠼⠙⠓⠃⠁⠨⠑ ok", { exact: ["maya-4821.5"] }).length).toBeGreaterThan(0);
    expect(findLeaks("she moved to room ⠼⠁⠚⠙⠃⠨⠑ last week", { privateVocab: ["room 1042.5"] }).length).toBeGreaterThan(0);
    expect(findLeaks("id maya-⠼⠁⠂⠚⠙⠃ ok", { exact: ["maya-1,042"] }).length).toBeGreaterThan(0);
    expect(findLeaks("she moved to room ⠼⠁⠂⠚⠙⠃ last week", { privateVocab: ["room 1,042"] }).length).toBeGreaterThan(0);
  });

  test.each([
    "⠐⠑ after, she said",
    "the ⠐⠝ was written down",
    "id maya-⠐⠞ ok",
    "⠨⠓⠑⠇⠇⠕ there",
    "it costs ⠼⠉⠨⠑ dollars",
    "⠓⠑⠇⠇⠕⠂ ⠺⠕⠗⠇⠙ today",
    "⠮ ⠑⠧⠢⠔⠛ ⠍⠜⠅⠑⠞ opens",
  ])("stays clean on word-initial dot-5 and benign Braille: %s", text => {
    expect(findLeaks(text, { privateVocab: ["absence", "divorce", "room 1,042"], exact: ["maya-ment", "maya-4821.5"] })).toEqual([]);
  });

  test("still blocks plain and grade-1 Braille spellings", () => {
    expect(findLeaks("her absence was noted", { privateVocab: ["absence"] }).length).toBeGreaterThan(0);
    expect(findLeaks("the ⠙⠊⠧⠕⠗⠉⠑ was final", { privateVocab: ["divorce"] }).length).toBeGreaterThan(0);
    expect(findLeaks("call ⠼⠃⠁⠃⠤⠼⠑⠑⠑⠤⠼⠚⠁⠚⠃ today", {}).some(r => r.startsWith("contact:"))).toBe(true);
  });
});
