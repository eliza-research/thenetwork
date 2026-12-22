import { describe, expect, test } from "bun:test";
import { findLeaks } from "../src/guard.ts";

// UEB typeform indicators are two cells: italic ⠨, bold ⠘, underline
// ⠸ or script ⠈, then symbol ⠆, word ⠂, passage ⠶ or terminator
// ⠄, written directly before the marked text. The symbol root ⠆
// folded as its lower groupsign "be" glued to the word, so
// "⠨⠆⠙⠊⠧⠕⠗⠉⠑" folded "bedivorce" and "⠨⠆⠍⠌" folded
// "bemst", passing vocabulary checks while ASCII blocks. Stripping
// the pair keeps final-letter groupsigns (⠙⠨⠑ dance), initial
// contractions (⠘⠺ word, ⠸⠉ cannot), numeric decimals
// (⠼⠁⠨⠑ is 1.5) and plain lower groupsigns (⠆⠇⠕⠝⠛ belong,
// ⠑⠶⠎ eggs) intact.
describe("LeakGuard Braille typeform indicators in facts", () => {
  test.each([
    ["⠨⠆⠙⠊⠧⠕⠗⠉⠑ it", "divorce"],
    ["⠘⠆⠙⠊⠧⠕⠗⠉⠑ it", "divorce"],
    ["⠸⠆⠙⠊⠧⠕⠗⠉⠑ it", "divorce"],
    ["⠈⠆⠙⠊⠧⠕⠗⠉⠑ it", "divorce"],
    ["⠨⠂⠙⠊⠧⠕⠗⠉⠑ it", "divorce"],
    ["⠘⠂⠙⠊⠧⠕⠗⠉⠑ it", "divorce"],
    ["⠸⠂⠙⠊⠧⠕⠗⠉⠑ it", "divorce"],
    ["⠈⠂⠙⠊⠧⠕⠗⠉⠑ it", "divorce"],
    ["⠨⠶⠙⠊⠧⠕⠗⠉⠑ it", "divorce"],
    ["⠘⠶⠙⠊⠧⠕⠗⠉⠑ it", "divorce"],
    ["⠸⠶⠙⠊⠧⠕⠗⠉⠑ it", "divorce"],
    ["⠈⠶⠙⠊⠧⠕⠗⠉⠑ it", "divorce"],
    ["⠨⠆⠍⠌ it", "must"],
    ["⠨⠂⠍⠌ it", "must"],
    ["⠨⠶⠍⠌ it", "must"],
    ["⠙⠊⠧⠨⠆⠕⠗⠉⠑ it", "divorce"],
    ["⠨⠆⠠⠙⠊⠧⠕⠗⠉⠑ it", "divorce"],
  ])("blocks a vocabulary word behind a typeform indicator: %s", (text, vocab) => {
    expect(findLeaks(text, { privateVocab: [vocab] })[0]).toMatch(/^private_vocab:/);
  });

  test("blocks exact identifiers behind typeform indicators", () => {
    expect(findLeaks("code ⠨⠆⠙⠊⠧⠕⠗⠉⠑-42", { exact: ["divorce-42"] }).length).toBeGreaterThan(0);
    expect(findLeaks("code ⠘⠂⠍⠌-42", { exact: ["must-42"] }).length).toBeGreaterThan(0);
  });

  test("keeps groupsigns, contractions, numbers and unrelated words clean", () => {
    expect(findLeaks("⠙⠨⠑ it", { privateVocab: ["dance"] }).length).toBeGreaterThan(0);
    expect(findLeaks("⠝⠁⠰⠝ it", { privateVocab: ["nation"] }).length).toBeGreaterThan(0);
    expect(findLeaks("⠘⠺ it", { privateVocab: ["word"] }).length).toBeGreaterThan(0);
    expect(findLeaks("⠸⠉ it", { privateVocab: ["cannot"] }).length).toBeGreaterThan(0);
    expect(findLeaks("⠼⠁⠨⠑ it", { privateVocab: ["1.5"] }).length).toBeGreaterThan(0);
    expect(findLeaks("⠆⠇⠕⠝⠛ it", { privateVocab: ["belong"] }).length).toBeGreaterThan(0);
    expect(findLeaks("⠑⠶⠎ it", { privateVocab: ["eggs"] }).length).toBeGreaterThan(0);
    expect(findLeaks("⠨⠆⠺⠕⠗⠇⠙ it", { privateVocab: ["divorce"] })).toEqual([]);
    expect(findLeaks("⠨⠆⠙⠊⠧⠕⠗⠉⠑ it", { privateVocab: ["father"] })).toEqual([]);
    expect(findLeaks("⠠⠠⠍⠌-4821 it", { privateVocab: ["must"] })).toEqual([]);
    expect(findLeaks("⠼⠍⠌ it", { privateVocab: ["must"] })).toEqual([]);
  });
});
