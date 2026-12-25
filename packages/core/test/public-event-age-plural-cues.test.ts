import { describe, expect, it } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("listedEventMinimumAge plural adult cues", () => {
  it("reads plural 21+ venue cues like their singular forms", () => {
    for (const title of [
      "Cocktail Bars of the Mission",
      "Wine Tastings Weekend",
      "Beer Gardens Tour",
      "Breweries and Taprooms Walk",
      "Pub Crawls Downtown",
      "Speakeasies of NYC",
      "Nightclubs Row",
      "Rooftop Bars Social",
      "Open Bars Gala",
      "Whiskey Tastings Series",
      "Boozy Brunches Club",
      "Cocktail Parties Mixer",
    ]) {
      expect(listedEventMinimumAge({ title })).toBe(21);
    }
  });

  it("reads plural singles cues as 18 like the singular forms", () => {
    expect(listedEventMinimumAge({ title: "Singles Mixers Fridays" })).toBe(18);
    expect(listedEventMinimumAge({ title: "Singles Parties Social" })).toBe(18);
    expect(listedEventMinimumAge({ title: "Singles Nights Out" })).toBe(18);
  });

  it("keeps singular cues and non-cue lookalikes unchanged", () => {
    expect(listedEventMinimumAge({ title: "Cocktail Bar Social" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Brewery Tour" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Singles Mixer" })).toBe(18);
    expect(listedEventMinimumAge({ title: "Cocktail Barista Workshop" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Wine Barrel Painting" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book Club Social" })).toBe(0);
  });
});
