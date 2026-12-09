import { describe, expect, test } from "vitest";
import { sanitizeProspectFacets } from "../src/externalMatchmaker.ts";

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u;
const ZWJ_EMOJI = "👩‍💻";
const FLAG = "🇮🇩";

describe("sanitizeProspectFacets grapheme clusters", () => {
  test("keeps a surrogate pair whole when it straddles the 120-unit cut", () => {
    const out = sanitizeProspectFacets({ interest: "x".repeat(119) + "😀" + "y".repeat(50) });
    const value = out.interest as string;
    expect(value.length).toBeLessThanOrEqual(120);
    expect(LONE_SURROGATE.test(value)).toBe(false);
    expect(value.includes("😀") || !value.includes("😀".slice(0, 1))).toBe(true);
  });

  test("keeps a flag whole when it straddles the 120-unit cut", () => {
    const out = sanitizeProspectFacets({ interest: "x".repeat(119) + FLAG + "y".repeat(50) });
    const value = out.interest as string;
    expect(value.length).toBeLessThanOrEqual(120);
    expect(LONE_SURROGATE.test(value)).toBe(false);
    expect(value.includes(FLAG) || !value.includes("🇮")).toBe(true);
  });

  test("keeps a ZWJ emoji whole when it straddles the 120-unit cut", () => {
    const out = sanitizeProspectFacets({ interest: "x".repeat(118) + ZWJ_EMOJI + "y".repeat(50) });
    const value = out.interest as string;
    expect(value.length).toBeLessThanOrEqual(120);
    expect(LONE_SURROGATE.test(value)).toBe(false);
    expect(value.includes(ZWJ_EMOJI) || !value.includes("👩")).toBe(true);
  });

  test("leaves short facet values unchanged", () => {
    expect(sanitizeProspectFacets({ interest: "hiking", activity: "coffee" })).toEqual({
      interest: "hiking",
      activity: "coffee",
    });
    const plain = "a".repeat(120);
    expect(sanitizeProspectFacets({ interest: plain })).toEqual({ interest: plain });
  });
});
