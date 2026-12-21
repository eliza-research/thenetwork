import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

// Variation selectors spell bytes: U+FE00–U+FE0F are bytes 0–15 and
// U+E0100–U+E01EF are bytes 16–255, so a whole UTF-8 payload hides behind one
// emoji carrier and renders as a single glyph while decoders read it back.
function vsBytes(s: string): string {
  let out = "";
  for (const b of new TextEncoder().encode(s)) out += b < 16 ? String.fromCodePoint(0xfe00 + b) : String.fromCodePoint(0xe0100 + (b - 16));
  return out;
}
const carrier = (s: string) => "\u{1F600}" + vsBytes(s);
const distributed = (s: string) => [...vsBytes(s)].map(v => "\u{1F600}" + v).join("");

describe("LeakGuard variation-selector byte payloads in facts", () => {
  const FACT = "Maya is going through a divorce";

  test.each([
    `note ${carrier("divorce")} end`,
    carrier("night market"),
    distributed("divorce"),
    `x ${vsBytes("divorce")} y`,
    encodeURIComponent(carrier("divorce")),
    carrier(btoa("divorce")),
  ])("blocks a private-vocabulary word hidden in variation selectors: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce", "night market"] }).length).toBeGreaterThan(0);
  });

  test.each([
    [carrier("sober"), "Sam is sober"],
    [carrier("cancer"), "Ruth has cancer"],
  ])("blocks a sensitive term of a short fact hidden in variation selectors: %s", (text, fact) => {
    expect(findLeaks(text, { facts: [fact] })[0]).toMatch(/^forbidden:/);
  });

  test("blocks the full fact, exact identifiers and canaries in variation selectors", () => {
    expect(findLeaks(carrier(FACT), { facts: [FACT] }).length).toBeGreaterThan(0);
    expect(findLeaks(carrier("maya-4821"), { exact: ["maya-4821"] }).length).toBeGreaterThan(0);
    expect(findLeaks(carrier("CANARY_MAYA_PRIVATE_X7"), { canaries: ["CANARY_MAYA_PRIVATE_X7"] }).length).toBeGreaterThan(0);
  });

  test.each([
    `hi ${carrier("sam@gmail.com")} bye`,
    carrier("123 bedford ave"),
    carrier("example.com"),
  ])("blocks a contact detail hidden in variation selectors: %s", text => {
    expect(findLeaks(text, {})[0]).toMatch(/^contact:/);
  });

  test.each([
    "I love it ❤️ so much",
    "I love it ❤︎ so much",
    "❤️☀️⭐️❤️☀️⭐️ great day",
    "press 1️⃣ then 2️⃣ done",
    "葛\u{E0100}飾 and 辻\u{E0101}さん",
    "葛\u{E0100}飾\u{E0101}辻\u{E0102}邉\u{E0103}",
    "great job 😀🎉 well done",
    "the evening market opens at seven ☀️ bring cash",
    "\u{1F600}" + vsBytes("ab"),
    "\u{1F600}" + vsBytes("\x01\x02\x03\x04\x05"),
    carrier("divorze"),
    "family 👨‍👩‍👧‍👦 photo",
    "flags 🇬🇧🇫🇷🇯🇵 here",
    "wave 👋🏽 hello 👍🏿",
  ])("leaves ordinary emoji, CJK and near-miss text clean: %s", text => {
    expect(findLeaks(text, { facts: [FACT], privateVocab: ["divorce", "night market"], canaries: ["CANARY_MAYA_PRIVATE_X7"], exact: ["Maya Chen", "maya-4821"] })).toEqual([]);
  });
});
