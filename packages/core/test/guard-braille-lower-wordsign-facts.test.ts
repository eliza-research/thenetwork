import { describe, expect, test } from "bun:test";
import { findLeaks } from "../src/guard.ts";

// The lower wordsigns (⠆ be, ⠢ enough, ⠖ were, ⠦ his, ⠴ was) stand alone
// as whole words in grade-2 Braille ("in" ⠔ already expands everywhere).
// ⠢ folded only as its "en" groupsign and the rest stayed literal, so a
// vocabulary word, exact identifier or canary spelled with one passed
// every check, while the ASCII spelling blocks. Their punctuation
// readings (; ! ? and the closing quote) attach to the preceding word
// with no space, so expanding only standalone keeps "⠓⠑⠇⠇⠕⠖"
// (hello!) and "⠱⠁⠞⠦" (what?) clean, and longer words keep the
// groupsign reading ("⠢⠻⠛⠽" energy, "⠆⠇⠕⠝⠛" belong).
describe("LeakGuard Braille lower wordsigns in facts", () => {
  test.each([
    ["she will ⠆ there", "be"],
    ["that is ⠢ now", "enough"],
    ["they ⠖ here", "were"],
    ["that is ⠦ room", "his"],
    ["she ⠴ here", "was"],
    ["⠴ ⠦ room", "was his"],
    ["⠠⠦ room is hers", "his"],
    ["⠴⠂ she said", "was"],
  ])("blocks a vocabulary word with a lower wordsign: %s", (text, vocab) => {
    expect(findLeaks(text, { privateVocab: [vocab] })[0]).toMatch(/^private_vocab:/);
  });

  test("blocks exact identifiers and canaries with lower wordsigns", () => {
    expect(findLeaks("code ⠆-42 here", { exact: ["be-42"] }).length).toBeGreaterThan(0);
    expect(findLeaks("id ⠢_7 ok", { exact: ["enough_7"] }).length).toBeGreaterThan(0);
    expect(findLeaks("x CANARY_⠠⠠⠖_42 y", { canaries: ["CANARY_WERE_42"] }).length).toBeGreaterThan(0);
  });

  test("keeps punctuation readings, longer words and benign braille clean", () => {
    expect(findLeaks("⠓⠑⠇⠇⠕⠖ she said", { privateVocab: ["were"] })).toEqual([]);
    expect(findLeaks("⠱⠁⠞⠦ she asked", { privateVocab: ["his"] })).toEqual([]);
    expect(findLeaks("⠁⠆⠃ ok", { privateVocab: ["be"] })).toEqual([]);
    expect(findLeaks("⠓⠑⠇⠇⠕⠴ she said", { privateVocab: ["was"] })).toEqual([]);
    expect(findLeaks("⠢⠻⠛⠽ is high", { privateVocab: ["enough"] })).toEqual([]);
    expect(findLeaks("they ⠆⠇⠕⠝⠛ there", { privateVocab: ["be"] })).toEqual([]);
    expect(findLeaks("she will ⠆ there", { privateVocab: ["father"] })).toEqual([]);
    expect(findLeaks("code ⠖x here", { exact: ["werex"] })).toEqual([]);
  });
});
