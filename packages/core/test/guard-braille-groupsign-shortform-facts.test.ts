import { describe, expect, test } from "bun:test";
import { findLeaks } from "../src/guard.ts";

// The grade-2 shortforms built from a groupsign cell are whole words
// standing alone: ⠒⠉⠧ "conceive", ⠓⠻⠋ "herself", ⠭⠋ "itself",
// ⠎⠡ "such", ⠡⠝ "children". Folded cell by cell they read
// "concv"/"herf"/"xf"/"sch"/"chn", so a vocabulary word, exact
// identifier or possessive spelled with one passed every check, while
// the ASCII spelling blocks. Expanding only standalone keeps longer
// words ("⠎⠡⠇⠊⠅⠑" suchlike, "⠡⠝⠎"), initialisms
// ("⠠⠠⠎⠡-4821" is SCH-4821, not SUCH) and numbers clean.
describe("LeakGuard Braille groupsign shortforms in facts", () => {
  test.each([
    ["i ⠒⠉⠧ it", "conceive"],
    ["⠒⠉⠧⠛ now", "conceiving"],
    ["she ⠓⠻⠋ did", "herself"],
    ["it ⠭⠋ did", "itself"],
    ["⠎⠡ a day", "such"],
    ["the ⠡⠝ play", "children"],
    ["⠠⠎⠡ a day", "such"],
    ["⠠⠡⠝ play", "children"],
    ["my ⠡⠝⠄⠎ toys", "children"],
    ["⠎⠡⠆ then", "such"],
  ])("blocks a vocabulary word as a groupsign shortform: %s", (text, vocab) => {
    expect(findLeaks(text, { privateVocab: [vocab] })[0]).toMatch(/^private_vocab:/);
  });

  test("blocks exact identifiers with groupsign shortforms", () => {
    expect(findLeaks("code ⠎⠡-42", { exact: ["such-42"] }).length).toBeGreaterThan(0);
    expect(findLeaks("id ⠡⠝_7", { exact: ["children_7"] }).length).toBeGreaterThan(0);
    expect(findLeaks("code ⠓⠻⠋-9", { exact: ["herself-9"] }).length).toBeGreaterThan(0);
  });

  test("keeps longer words, initialisms and numbers clean", () => {
    expect(findLeaks("⠎⠡⠇⠊⠅⠑ this", { privateVocab: ["such"] })).toEqual([]);
    expect(findLeaks("⠡⠝⠎ here", { privateVocab: ["children"] })).toEqual([]);
    expect(findLeaks("⠓⠻⠋⠭ here", { privateVocab: ["herself"] })).toEqual([]);
    expect(findLeaks("⠒⠉⠧⠎ here", { privateVocab: ["conceive"] })).toEqual([]);
    expect(findLeaks("⠭⠋⠎ here", { privateVocab: ["itself"] })).toEqual([]);
    expect(findLeaks("⠁⠎⠡ here", { privateVocab: ["such"] })).toEqual([]);
    expect(findLeaks("code x⠎⠡", { exact: ["xsuch"] })).toEqual([]);
    expect(findLeaks("code ⠎⠡42", { exact: ["such42"] })).toEqual([]);
    expect(findLeaks("⠠⠠⠎⠡-4821-⠠⠠⠭⠽⠵", { privateVocab: ["such"] })).toEqual([]);
    expect(findLeaks("n ⠼⠎⠡ end", { privateVocab: ["such"] })).toEqual([]);
    expect(findLeaks("⠎⠡ a day", { privateVocab: ["father"] })).toEqual([]);
  });
});
