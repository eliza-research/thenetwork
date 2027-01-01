import { describe, expect, test } from "vitest";
import { SMS_MAX_CHARS, clampSms } from "../src/smsCopy.ts";

const ZWJ_EMOJI = "👩‍💻";
const FLAG = "🇺🇸";

describe("clampSms grapheme clusters", () => {
  test("keeps a ZWJ emoji whole when it straddles the cut", () => {
    const text = "a".repeat(354) + ZWJ_EMOJI + "b".repeat(50);
    const out = clampSms(text);
    expect(out.length).toBeLessThanOrEqual(SMS_MAX_CHARS);
    expect(out.endsWith("...")).toBe(true);
    expect(out).not.toContain("‍...");
    expect(out.includes(ZWJ_EMOJI) || !out.includes("👩")).toBe(true);
  });

  test("keeps a flag whole when it straddles the cut", () => {
    const text = "a".repeat(355) + FLAG + "b".repeat(50);
    const out = clampSms(text);
    expect(out.length).toBeLessThanOrEqual(SMS_MAX_CHARS);
    expect(out.endsWith("...")).toBe(true);
    expect(out).not.toContain("🇺...");
    expect(out.includes(FLAG) || !out.includes("🇺")).toBe(true);
  });

  test("keeps a surrogate pair whole at the cut", () => {
    const text = "a".repeat(356) + "💻" + "b".repeat(50);
    const out = clampSms(text);
    expect(out.length).toBeLessThanOrEqual(SMS_MAX_CHARS);
    expect(out).not.toContain("�");
    expect(out.includes("💻") || !out.includes("💻".slice(0, 1))).toBe(true);
  });

  test("leaves short text and plain truncation unchanged", () => {
    expect(clampSms("hello")).toBe("hello");
    const long = "word ".repeat(100);
    const out = clampSms(long);
    expect(out.length).toBeLessThanOrEqual(SMS_MAX_CHARS);
    expect(out.endsWith("...")).toBe(true);
  });
});
