import { describe, expect, test } from "vitest";
import { parseBrand, parseLinks } from "../src/site.ts";

const brand = {
  app: "Love", joinMode: "OpenJoin", accent: "Chartreuse", logo: "HeartMark",
  name: "slop.date", domain: "slop.date", keyword: "LOVE",
  headlineLead: "Find", headlineMark: "your", headlineTail: "person", skillName: "love",
};
const links = {
  prompt: "Read https://slop.date/skill and join me",
  skillUrl: "https://slop.date/skill",
  joinMessage: "LOVE",
  textLine: "+18087881821",
  messagesHref: "sms:+18087881821?body=LOVE",
};

describe("root data parsing", () => {
  test("a brand record with a blank name, domain, keyword or skill name is not a brand record", () => {
    expect(parseBrand(brand)).toMatchObject({ app: "Love", domain: "slop.date" });
    for (const field of ["name", "domain", "keyword", "skillName"] as const) {
      expect(parseBrand({ ...brand, [field]: "" })).toBeUndefined();
      expect(parseBrand({ ...brand, [field]: "   " })).toBeUndefined();
    }
  });

  test("landing links with a blank prompt, skill URL, join message, text line or Messages href are not landing links", () => {
    expect(parseLinks(links)).toEqual(links);
    for (const field of ["prompt", "skillUrl", "joinMessage", "textLine", "messagesHref"] as const) {
      expect(parseLinks({ ...links, [field]: "" })).toBeUndefined();
      expect(parseLinks({ ...links, [field]: "  " })).toBeUndefined();
    }
  });
});
