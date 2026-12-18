import { describe, expect, it } from "vitest";
import { readRoot } from "../src/site.ts";

const brand = JSON.stringify({
  app: "Ntwrk", name: "ntwrk", domain: "ntwrk.party", keyword: "network",
  joinMode: "InviteOnly", accent: "Black", logo: "GraphMark",
  headlineLead: "a", headlineMark: "b", headlineTail: "c", skillName: "ntwrk",
});
const links = JSON.stringify({
  prompt: "p", skillUrl: "https://example.test/skill", joinMessage: "j",
  textLine: "+1", messagesHref: "sms:+1",
});
const root = (minAge: string | undefined) => ({
  dataset: { page: "LandingPage", minAge, brandRecord: brand, landingLinks: links },
}) as unknown as HTMLElement;

describe("readRoot minimum join age", () => {
  it("an empty, negative or fractional data-min-age does not read as an age", () => {
    expect(readRoot(root(""), "")).toBeUndefined();
    expect(readRoot(root("-5"), "")).toBeUndefined();
    expect(readRoot(root("18.0"), "")).toBeUndefined();
    expect(readRoot(root("0"), "")).toBeUndefined();
    expect(readRoot(root(undefined), "")).toBeUndefined();
  });

  it("a plain whole-number age still reads", () => {
    expect(readRoot(root("18"), "")?.data.minJoinAge).toBe(18);
  });
});
