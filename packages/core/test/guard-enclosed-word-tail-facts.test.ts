import { describe, expect, test } from "bun:test";
import { findLeaks } from "../src/guard.ts";

// The tail of the enclosed-alphanumeric block has no NFKC decomposition either:
// the circled zero with slash (🄍, U+1F10D, beside the dingbat zeros already
// folded) and the squared word glyphs after the digit-words (U+1F1A5-U+1F1AC:
// squared small d, HC, HDR, HI-RES, LOSSLESS, SHV, UHD, VOD). They folded to
// nothing, so a phone whose zeros are 🄍, an exact identifier, a canary or a
// vocabulary word spelled with one passed every check while every reader saw
// the text. Read each glyph as the characters it displays, in the case it
// shows (the squared d is small; plain() lowercases the rest anyway).
describe("LeakGuard enclosed word tail and slash zero in facts", () => {
  const FACT = "Maya owes 4821 dollars";

  test.each([
    "call me at ❷❶❷-❺❺❺-🄍❶🄍❷ please",
    "call 212-555-🄍102 tonight",
    "reach me on +1 212 555 🄍102",
    encodeURIComponent("call ❷❶❷-❺❺❺-🄍❶🄍❷"),
  ])("blocks a contact detail with slash zeros: %s", text => {
    expect(findLeaks(text, {})[0]).toMatch(/^contact:/);
  });

  test.each([
    ["her id is maya-4🄍21 ok", "maya-4021"],
    ["her id is maya-🆥4821 ok", "maya-d4821"],
    ["the number 212555🄍102 is hers", "2125550102"],
  ])("blocks an exact identifier with enclosed tail glyphs: %s", (text, exact) => {
    expect(findLeaks(text, { exact: [exact] }).length).toBeGreaterThan(0);
  });

  test("blocks canaries and vocabulary with enclosed tail glyphs", () => {
    expect(findLeaks("x CANARY_MAYA_PRIVATE_X🄍 y", { canaries: ["CANARY_MAYA_PRIVATE_X0"] }).length).toBeGreaterThan(0);
    expect(findLeaks("token AB-1🄍34-XYZ here", { canaryShapes: true })).toContain("canary:shape");
    expect(findLeaks("x CANARY_🆫_PRIVATE y", { canaryShapes: true })).toContain("canary:shape");
    expect(findLeaks("she moved to room 1🄍42 last week", { privateVocab: ["room 1042"] }).length).toBeGreaterThan(0);
    expect(findLeaks("the 🆬 stream is private", { privateVocab: ["vod"] }).length).toBeGreaterThan(0);
    expect(findLeaks("a 🆩 file leaked", { privateVocab: ["lossless"] }).length).toBeGreaterThan(0);
    expect(findLeaks("the 🆨 scan leaked", { privateVocab: ["hi-res"] }).length).toBeGreaterThan(0);
    expect(findLeaks("🆧 🆫 🆦 🆪", { privateVocab: ["hdr"] }).length).toBeGreaterThan(0);
  });

  test.each([
    "the 🄍th item on the list",
    "watching 🆬 in 🆫 tonight, a 🆩 track",
    "🄯 2026 the studio, 🄎 turn left at the corner",
    "rated 🆧 and 🆨 by critics",
  ])("stays clean on benign enclosed tail glyphs: %s", text => {
    expect(findLeaks(text, { facts: [FACT], privateVocab: ["room 1042", "divorce"] })).toEqual([]);
  });

  test("keeps the canary shape's case sensitivity", () => {
    expect(findLeaks("token ab-1🄍34-xyz here", { canaryShapes: true })).toEqual([]);
  });

  test("still blocks plain and previously folded enclosed glyphs", () => {
    expect(findLeaks("call me at 212-555-0102 please", {})[0]).toMatch(/^contact:/);
    expect(findLeaks("call me at ❷❶❷-❺❺❺-⓿❶⓿❷ please", {})[0]).toMatch(/^contact:/);
    expect(findLeaks("the 🆓 stream is private", { privateVocab: ["free"] }).length).toBeGreaterThan(0);
    expect(findLeaks("token AB-1234-XYZ here", { canaryShapes: true })).toContain("canary:shape");
  });
});
