import { describe, expect, it } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("listedEventMinimumAge hyphenated adult cues", () => {
  it("reads hyphenated 21 cues like the spaced forms", () => {
    expect(listedEventMinimumAge({ title: "Cocktail-bar social" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Wine-tasting evening" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Beer-garden meetup" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Pub-crawl fundraiser" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Rooftop-bar party" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Open-bar reception" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Boozy-brunch club" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Whiskey-tasting night" })).toBe(21);
  });
  it("reads hyphenated 18 cues like the spaced forms", () => {
    expect(listedEventMinimumAge({ title: "Speed-dating night" })).toBe(18);
    expect(listedEventMinimumAge({ title: "Singles-mixer social" })).toBe(18);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "No-minors policy." })).toBe(18);
  });
  it("reads plural hyphenated cues like the singular forms", () => {
    expect(listedEventMinimumAge({ title: "Downtown cocktail-bars crawl" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Wine-bars night" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Beer-gardens party" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Dive-bars tour" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Singles-mixers social" })).toBe(18);
  });
  it("keeps all-ages listings at 0", () => {
    expect(listedEventMinimumAge({ title: "All-ages book club" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Family-friendly picnic" })).toBe(0);
  });
});
