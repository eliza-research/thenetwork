import { describe, expect, test } from "vitest";
import { parseBrand, parseLinks } from "./site.ts";

describe("site.ts root data hardening", () => {
  const validBrand = {
    app: "Love",
    name: "Slop Date",
    domain: "slop.date",
    keyword: "LOVE",
    joinMode: "OpenJoin",
    accent: "Rose",
    logo: "Heart",
    headlineLead: "Meet",
    headlineMark: "people",
    headlineTail: "nearby",
    skillName: "slop-date",
  };

  const validLinks = {
    prompt: "Join Slop Date",
    skillUrl: "https://slop.date/SKILL.md",
    joinMessage: "LOVE",
    textLine: "+12125550100",
    messagesHref: "sms:+12125550100?&body=LOVE",
  };

  test("parseLinks rejects javascript:, data:, protocol-relative, and control-char URLs", () => {
    expect(parseLinks(validLinks)).toEqual(validLinks);
    expect(parseLinks({ ...validLinks, skillUrl: "/SKILL.md" })?.skillUrl).toBe("/SKILL.md");

    for (const badSkillUrl of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "//evil.example/SKILL.md",
      "/\\evil.example/SKILL.md",
      "https://slop.date/SKILL.md\n",
      "   ",
    ]) {
      expect(parseLinks({ ...validLinks, skillUrl: badSkillUrl }), badSkillUrl).toBeUndefined();
    }

    for (const badMessagesHref of [
      "javascript:alert(1)",
      "data:text/html,hi",
      "/relative/not-allowed",
      "sms:+12125550100\r\n",
    ]) {
      expect(parseLinks({ ...validLinks, messagesHref: badMessagesHref }), badMessagesHref).toBeUndefined();
    }
  });

  test("parseBrand and parseLinks reject inherited prototype properties and blank brand identifiers", () => {
    expect(parseBrand(Object.create(validBrand))).toBeUndefined();
    expect(parseLinks(Object.create(validLinks))).toBeUndefined();
    expect(parseBrand({ ...validBrand, name: "   " })).toBeUndefined();
    expect(parseBrand({ ...validBrand, domain: "" })).toBeUndefined();
    expect(parseBrand({ ...validBrand, skillName: "  " })).toBeUndefined();
  });
});
