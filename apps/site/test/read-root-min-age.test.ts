import { describe, expect, test } from "vitest";
import { readRoot } from "../src/site.ts";

const brand = JSON.stringify({ app: "Slop", name: "slop.date", domain: "slop.date", keyword: "slop", joinMode: "OpenJoin", accent: "Chartreuse", logo: "HeartMark", headlineLead: "Let your agent find you the perfect ", headlineMark: "date", headlineTail: ".", skillName: "slop-date" });
const links = JSON.stringify({ prompt: "p", skillUrl: "u", joinMessage: "j", textLine: "t", messagesHref: "m" });
const root = (minAge: string) => ({ dataset: { page: "LandingPage", minAge, brandRecord: brand, landingLinks: links } }) as never;

describe("readRoot minimum join age", () => {
  test("negative, hex, exponent and zero ages are refused", () => {
    for (const bad of ["-5", "0x12", "1e2", "0", "+13", "13.0"]) {
      expect(readRoot(root(bad), "")).toBeUndefined();
    }
  });
  test("a plain decimal age is read back", () => {
    expect(readRoot(root("13"), "")?.data.minJoinAge).toBe(13);
    expect(readRoot(root("18"), "")?.data.minJoinAge).toBe(18);
  });
});
