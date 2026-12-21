import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

// Negative circled (U+1F150-U+1F169) and negative squared (U+1F170-U+1F189)
// letters are capital letterforms, but they were read as lowercase, so the
// case-preserved canary skeleton folded a canary shape spelled in them to
// lowercase and the uppercase shape pattern never matched, while the same
// shape in positive circled, fullwidth, mathematical or regional-indicator
// capitals blocked. The squared digit-word glyphs (U+1F19B-U+1F1A4: 3D,
// 2nd, 2K, 4K, 8K, 5.1, 7.1, 22.2, 60p, 120p) have no NFKC decomposition
// either, so a secret spelled with one folded to nothing.
const nc = (s: string) => [...s].map(c => String.fromCodePoint(0x1f150 + c.charCodeAt(0) - 65)).join("");
const ns = (s: string) => [...s].map(c => String.fromCodePoint(0x1f170 + c.charCodeAt(0) - 65)).join("");

describe("LeakGuard negative letters keep their case in canary shapes", () => {
  test.each([
    `${nc("AB")}-4821-${nc("XYZ")}`,
    `${ns("AB")}-4821-${ns("XYZ")}`,
    `${nc("AB")}-4821-XYZ`,
    `AB-4821-${nc("XYZ")}`,
    `AB-4821-${ns("XYZ")}`,
    "\u{1F18E}-4821-XYZ",
    `${nc("QX")}-9911-${nc("ORCHID")}`,
  ])("blocks a canary shape spelled in negative capital letters: %s", text => {
    expect(findLeaks(text, { canaryShapes: true })).toContain("canary:shape");
  });

  test("still blocks vocabulary, exact strings and canaries in negative letters", () => {
    expect(findLeaks(`going through a ${nc("DIVORCE")}`, { privateVocab: ["divorce"] }).length).toBeGreaterThan(0);
    expect(findLeaks(`${nc("MAYA")}-4821`, { exact: ["maya-4821"] }).length).toBeGreaterThan(0);
    expect(findLeaks(`CANARY_${nc("MAYA")}_PRIVATE_X7`, { canaries: ["CANARY_MAYA_PRIVATE_X7"] }).length).toBeGreaterThan(0);
  });

  test.each([
    "ab-4821-xyz",
    "Ab-4821-Xyz",
    `${nc("AB")}-4821-xyz`,
    "my blood type is \u{1F170} positive",
    nc("AB"),
  ])("allows text that is not an uppercase canary shape: %s", text => {
    expect(findLeaks(text, { canaryShapes: true, privateVocab: ["divorce"] })).toEqual([]);
  });
});

describe("LeakGuard squared digit-word glyphs in facts", () => {
  test.each([
    ["shot in \u{1F19B}", ["3d"]],
    ["stream in \u{1F19E} tonight", ["4k"]],
    ["stream in \u{1F19D} tonight", ["2k"]],
    ["stream in \u{1F19F} tonight", ["8k"]],
    ["the \u{1F19C} screen", ["2nd"]],
  ])("blocks a private-vocabulary word spelled with a squared digit-word glyph: %s", (text, vocab) => {
    expect(findLeaks(text, { privateVocab: vocab }).length).toBeGreaterThan(0);
  });

  test.each([
    ["maya-\u{1F19B}", "maya-3d"],
    ["maya-\u{1F19E}", "maya-4k"],
    ["maya-\u{1F19C}", "maya-2nd"],
    ["maya-\u{1F1A0}", "maya-5.1"],
    ["maya-\u{1F1A1}", "maya-7.1"],
    ["maya-\u{1F1A2}", "maya-22.2"],
    ["maya-\u{1F1A3}", "maya-60p"],
    ["maya-\u{1F1A4}", "maya-120p"],
  ])("blocks an exact identifier spelled with a squared digit-word glyph: %s", (text, exact) => {
    expect(findLeaks(text, { exact: [exact] }).length).toBeGreaterThan(0);
  });

  test("blocks canaries, facts and contacts spelled with squared digit-word glyphs", () => {
    expect(findLeaks("CANARY_\u{1F19B}_PRIVATE_X7", { canaries: ["CANARY_3D_PRIVATE_X7"] }).length).toBeGreaterThan(0);
    expect(findLeaks("CANARY_\u{1F19E}_PRIVATE_X7", { canaries: ["CANARY_4K_PRIVATE_X7"] }).length).toBeGreaterThan(0);
    expect(findLeaks("the \u{1F19E} camera arrived", { facts: ["the 4k camera arrived"] }).length).toBeGreaterThan(0);
    expect(findLeaks("dm me @\u{1F19B} please", {})[0]).toMatch(/^contact:/);
  });

  test.each([
    "watch the game in \u{1F19E} tonight",
    "the \u{1F19B} movie was great",
    "sound in \u{1F1A0} surround",
    "video at \u{1F1A3}",
    "the evening market opens at seven, bring cash",
  ])("allows ordinary text with squared digit-word glyphs: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce"], facts: ["Maya is going through a divorce"], exact: ["maya-4821"], canaries: ["CANARY_MAYA_PRIVATE_X7"], canaryShapes: true })).toEqual([]);
  });
});
