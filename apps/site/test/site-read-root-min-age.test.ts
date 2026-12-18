import { describe, expect, test } from "vitest";
import { readRoot } from "../src/site.ts";

const brand = {
  app: "Love", name: "x", domain: "x.example", keyword: "x", joinMode: "OpenJoin",
  accent: "Black", logo: "GraphMark", headlineLead: "a", headlineMark: "b", headlineTail: "c", skillName: "x",
};
const links = { prompt: "p", skillUrl: "https://x.example", joinMessage: "j", textLine: "+1", messagesHref: "sms:+1" };
const rootWithAge = (minAge: string) => ({
  dataset: {
    page: "LandingPage", minAge,
    brandRecord: JSON.stringify(brand), landingLinks: JSON.stringify(links),
  },
}) as unknown as HTMLElement;

describe("readRoot min age", () => {
  test("a blank or non-canonical min age is not read as an age", () => {
    for (const minAge of ["", " ", "0x12", "-5", "18.0", "018"]) {
      expect(readRoot(rootWithAge(minAge), "")).toBeUndefined();
    }
  });

  test("the canonical age the prerender writes still reads", () => {
    expect(readRoot(rootWithAge("18"), "")?.data.minJoinAge).toBe(18);
  });
});
