import { describe, expect, test } from "bun:test";
import { findLeaks } from "../src/guard.ts";

// The remaining UEB shortforms are whole words standing alone, most of
// them built from a groupsign/lower/initial cell: ⠆⠉ "because",
// ⠆⠋ "before", ⠁⠇⠹ "although", ⠋⠌ "first", ⠍⠌ "must",
// ⠐⠕⠋ "oneself", ⠏⠻⠓ "perhaps", ⠮⠍⠧⠎ "themselves", plus
// plain ⠭⠎ "its" and ⠽⠗⠧⠎ "yourselves". Folded cell by cell
// they read "bec"/"bef"/"alth"/"fst"/"mst"/"onef"/"perh"/"themvs"/
// "xs"/"yrvs", so a vocabulary word or exact identifier spelled with
// one passed every check, while the ASCII spelling blocks. Expanding
// only standalone keeps longer words (⠍⠌⠽ musty, ⠆⠋⠗⠑),
// initialisms (⠠⠠⠍⠌-4821 is MST-4821, not MUST) and numbers
// clean, and ⠐⠕ "one", ⠳ "out", ⠮ "the" keep their readings.
describe("LeakGuard Braille remaining shortforms in facts", () => {
  test.each([
    ["⠁⠇⠹ it", "although"],
    ["⠆⠉ it", "because"],
    ["⠆⠋ it", "before"],
    ["⠆⠓ it", "behind"],
    ["⠆⠇ it", "below"],
    ["⠆⠝ it", "beneath"],
    ["⠆⠎ it", "beside"],
    ["⠆⠞ it", "between"],
    ["⠆⠽ it", "beyond"],
    ["⠋⠌ it", "first"],
    ["⠍⠡ it", "much"],
    ["⠍⠌ it", "must"],
    ["⠐⠕⠋ it", "oneself"],
    ["⠳⠗⠧⠎ it", "ourselves"],
    ["⠏⠻⠉⠧ it", "perceive"],
    ["⠏⠻⠉⠧⠛ it", "perceiving"],
    ["⠏⠻⠓ it", "perhaps"],
    ["⠩⠙ it", "should"],
    ["⠮⠍⠧⠎ it", "themselves"],
    ["⠹⠽⠋ it", "thyself"],
    ["⠭⠎ it", "its"],
    ["⠽⠗⠧⠎ it", "yourselves"],
    ["⠠⠐⠕⠋ it", "oneself"],
    ["⠠⠍⠌ it", "must"],
  ])("blocks a vocabulary word as a remaining shortform: %s", (text, vocab) => {
    expect(findLeaks(text, { privateVocab: [vocab] })[0]).toMatch(/^private_vocab:/);
  });

  test("blocks exact identifiers with remaining shortforms", () => {
    expect(findLeaks("code ⠍⠌-42", { exact: ["must-42"] }).length).toBeGreaterThan(0);
    expect(findLeaks("id ⠐⠕⠋_7", { exact: ["oneself_7"] }).length).toBeGreaterThan(0);
    expect(findLeaks("code ⠽⠗⠧⠎-9", { exact: ["yourselves-9"] }).length).toBeGreaterThan(0);
  });

  test("keeps longer words, initialisms and numbers clean", () => {
    expect(findLeaks("⠍⠌⠽ it", { privateVocab: ["must"] })).toEqual([]);
    expect(findLeaks("⠐⠕⠋⠎ it", { privateVocab: ["oneself"] })).toEqual([]);
    expect(findLeaks("⠆⠋⠗⠑ it", { privateVocab: ["before"] })).toEqual([]);
    expect(findLeaks("⠏⠻⠓⠎ it", { privateVocab: ["perhaps"] })).toEqual([]);
    expect(findLeaks("⠠⠠⠍⠌-4821 it", { privateVocab: ["must"] })).toEqual([]);
    expect(findLeaks("⠼⠍⠌ it", { privateVocab: ["must"] })).toEqual([]);
    expect(findLeaks("⠍⠌ it", { privateVocab: ["father"] })).toEqual([]);
  });

  test("keeps the standalone readings the shortforms build on", () => {
    expect(findLeaks("⠐⠕ it", { privateVocab: ["one"] }).length).toBeGreaterThan(0);
    expect(findLeaks("⠳ it", { privateVocab: ["out"] }).length).toBeGreaterThan(0);
    expect(findLeaks("⠮ it", { privateVocab: ["the"] }).length).toBeGreaterThan(0);
    expect(findLeaks("⠆⠇⠕⠝⠛ it", { privateVocab: ["belong"] }).length).toBeGreaterThan(0);
  });
});
