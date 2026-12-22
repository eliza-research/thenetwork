import { describe, expect, test } from "bun:test";
import { findLeaks } from "../src/guard.ts";

// The lower groupsigns read by position in grade-2 Braille: word-initial
// ⠆ "be", ⠒ "con", ⠲ "dis" (belong, control, disable) and word-medial
// ⠂ "ea", ⠆ "bb", ⠒ "cc", ⠲ "dd", ⠖ "ff", ⠶ "gg" (head, rabbit,
// account, address, coffee, eggs). ⠆/⠒/⠖/⠶ stayed literal and ⠂/⠲
// folded as ","/"." so a vocabulary word, exact identifier or canary
// spelled with one passed every check, while the ASCII spelling blocks.
// Their punctuation readings (; : . , !) attach to the preceding word and
// are followed by a space or the end, never by a letter cell with no
// space, so expanding only in those positions keeps "⠓⠑⠇⠇⠕⠖"
// (hello!), "⠑⠝⠙⠲ ⠝⠑⠭⠞" (end. next) and "⠓⠑⠇⠇⠕⠂ ⠺⠕⠗⠇⠙"
// (hello, world) clean.
describe("LeakGuard Braille lower groupsigns in facts", () => {
  test.each([
    ["they ⠆⠇⠕⠝⠛ there", "belong"],
    ["⠒⠞⠗⠕⠇ panel", "control"],
    ["⠲⠁⠃⠇⠑ it", "disable"],
    ["⠠⠆⠇⠕⠝⠛ to us", "belong"],
    ["⠓⠂⠙ first", "head"],
    ["⠗⠁⠆⠊⠞ hole", "rabbit"],
    ["⠁⠒⠳⠝⠞ book", "account"],
    ["⠁⠲⠗⠑⠎⠎ book", "address"],
    ["⠉⠕⠖⠑⠑ shop", "coffee"],
    ["⠑⠶⠎ here", "eggs"],
  ])("blocks a vocabulary word with a lower groupsign: %s", (text, vocab) => {
    expect(findLeaks(text, { privateVocab: [vocab] })[0]).toMatch(/^private_vocab:/);
  });

  test("blocks exact identifiers and canaries with lower groupsigns", () => {
    expect(findLeaks("code ⠆⠇⠕⠝⠛-42", { exact: ["belong-42"] }).length).toBeGreaterThan(0);
    expect(findLeaks("id ⠉⠕⠖⠑⠑_7", { exact: ["coffee_7"] }).length).toBeGreaterThan(0);
    expect(findLeaks("x CANARY_⠠⠠⠒⠞⠗⠕⠇_42 y", { canaries: ["CANARY_CONTROL_42"] }).length).toBeGreaterThan(0);
  });

  test("keeps punctuation readings and benign braille clean", () => {
    expect(findLeaks("⠓⠑⠇⠇⠕⠖ she said", { privateVocab: ["were", "helloff"] })).toEqual([]);
    expect(findLeaks("⠑⠝⠙⠲ ⠝⠑⠭⠞", { privateVocab: ["enddis", "enddd", "dis"] })).toEqual([]);
    expect(findLeaks("⠝⠕⠞⠑⠒ ⠞⠓⠊⠎", { privateVocab: ["notecon", "notecc", "con"] })).toEqual([]);
    expect(findLeaks("⠁⠆ ⠃", { privateVocab: ["be", "abb"] })).toEqual([]);
    expect(findLeaks("⠓⠑⠇⠇⠕⠂ ⠺⠕⠗⠇⠙", { privateVocab: ["helloea", "ea"] })).toEqual([]);
    expect(findLeaks("she will ⠆ there", { privateVocab: ["be"] }).length).toBeGreaterThan(0);
    expect(findLeaks("they ⠖ here", { privateVocab: ["were"] }).length).toBeGreaterThan(0);
    expect(findLeaks("they ⠆⠇⠕⠝⠛ there", { privateVocab: ["father"] })).toEqual([]);
    expect(findLeaks("code x⠆⠇⠕⠝⠛", { exact: ["xbelong"] })).toEqual([]);
  });
});
