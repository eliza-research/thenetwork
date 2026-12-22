import { describe, expect, test } from "bun:test";
import { findLeaks } from "../src/guard.ts";

// The strong groupsigns (⠡ ch, ⠩ sh, ⠹ th, ⠱ wh, ⠳ ou, ⠌ st) are also
// grade-2 strong wordsigns: standing alone as a whole word they read
// "child", "shall", "this", "which", "out" and "still". Folded only as
// their groupsign letters, "child" (⠡) folded to "ch" and "still" (⠌)
// to "st", so a vocabulary word, exact identifier or canary spelled with
// one passed every check, while the ASCII spelling blocks. They expand
// only standalone, so longer words keep the groupsign reading
// ("⠡⠑⠑⠎⠑" cheese, "⠹⠊⠝" thin, "⠌⠁⠝⠙" stand).
describe("LeakGuard Braille strong wordsigns in facts", () => {
  test.each([
    ["the ⠡ lives nearby", "child"],
    ["we ⠩ go tomorrow", "shall"],
    ["⠹ is hers", "this"],
    ["⠱ one is hers", "which"],
    ["she went ⠳ today", "out"],
    ["she is ⠌ here", "still"],
    ["⠹ ⠡ is maya", "this child"],
    ["⠠⠡ said hello", "child"],
    ["⠹⠂ she said", "this"],
    ["the ⠡⠄⠎ room", "child"],
  ])("blocks a vocabulary word with a strong wordsign: %s", (text, vocab) => {
    expect(findLeaks(text, { privateVocab: [vocab] })[0]).toMatch(/^private_vocab:/);
  });

  test("blocks exact identifiers and canaries with strong wordsigns", () => {
    expect(findLeaks("code ⠡-42 here", { exact: ["child-42"] }).length).toBeGreaterThan(0);
    expect(findLeaks("id ⠌_7 ok", { exact: ["still_7"] }).length).toBeGreaterThan(0);
    expect(findLeaks("x CANARY_⠠⠠⠡_42 y", { canaries: ["CANARY_CHILD_42"] }).length).toBeGreaterThan(0);
  });

  test("keeps groupsigns in longer words and benign braille clean", () => {
    expect(findLeaks("the ⠡⠥⠗⠡ bell", { privateVocab: ["church"] }).length).toBeGreaterThan(0);
    expect(findLeaks("the ⠡⠑⠑⠎⠑ plate", { privateVocab: ["child"] })).toEqual([]);
    expect(findLeaks("a ⠩⠑⠇⠇ on shore", { privateVocab: ["shall"] })).toEqual([]);
    expect(findLeaks("a ⠹⠊⠝ slice", { privateVocab: ["this"] })).toEqual([]);
    expect(findLeaks("⠱⠑⠝ did she call", { privateVocab: ["which"] })).toEqual([]);
    expect(findLeaks("they ⠌⠁⠝⠙ there", { privateVocab: ["still"] })).toEqual([]);
    expect(findLeaks("the ⠡ lives nearby", { privateVocab: ["father"] })).toEqual([]);
    expect(findLeaks("code ⠡x here", { exact: ["childx"] })).toEqual([]);
  });
});
