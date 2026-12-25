import { describe, expect, test } from "vitest";
import { eventPassesRedLines, inferSinglesActivityKind } from "../src/external-recs/events.ts";

describe("inferSinglesActivityKind plural alcohol nouns", () => {
  test("plural forms classify as the same alcohol activity as the singular", () => {
    expect(inferSinglesActivityKind("Singles Wine Tastings Night")).toBe("wine_bar");
    expect(inferSinglesActivityKind("Cocktails and Conversation")).toBe("cocktail");
    expect(inferSinglesActivityKind("Speakeasies of the City Social")).toBe("cocktail");
    expect(inferSinglesActivityKind("Breweries Tour for Singles")).toBe("brewery");
    expect(inferSinglesActivityKind("Craft Beers Mixer")).toBe("brewery");
    expect(inferSinglesActivityKind("Beer Gardens Social")).toBe("brewery");
    expect(inferSinglesActivityKind("Bar Crawls for Singles")).toBe("drinks");
    expect(inferSinglesActivityKind("Happy Hours Mixer")).toBe("drinks");
    expect(inferSinglesActivityKind("Pubs and People Social")).toBe("bar");
    expect(inferSinglesActivityKind("Taverns Night Out")).toBe("bar");
    expect(inferSinglesActivityKind("Beers with New Friends")).toBe("drinks");
    expect(inferSinglesActivityKind("Wines of the World Social")).toBe("drinks");
  });

  test("a plural alcohol event does not pass a strict-sober or non-drinker red line", () => {
    for (const title of ["Cocktails and Conversation", "Breweries Tour for Singles", "Happy Hours Mixer", "Beers with New Friends"]) {
      expect(eventPassesRedLines({ title, summary: "Meet new people" }, { strictSober: true }, "nyc")).toBe(false);
      expect(eventPassesRedLines({ title, summary: "Meet new people" }, { nonDrinker: true }, "nyc")).toBe(false);
    }
  });

  test("singular forms and non-alcohol guards are unchanged", () => {
    expect(inferSinglesActivityKind("Wine Bar Social")).toBe("wine_bar");
    expect(inferSinglesActivityKind("Cocktail Mixer")).toBe("cocktail");
    expect(inferSinglesActivityKind("Brewery Tour")).toBe("brewery");
    expect(inferSinglesActivityKind("Non-alcoholic beers and board games")).toBe("coffee");
    expect(inferSinglesActivityKind("Soft drinks social")).toBe("coffee");
    expect(inferSinglesActivityKind("Juice bars and yoga")).toBe("coffee");
    expect(inferSinglesActivityKind("Coffee and conversation")).toBe("coffee");
    expect(
      eventPassesRedLines({ title: "Coffee and conversation", summary: "Meet new people" }, { strictSober: true }, "nyc"),
    ).toBe(true);
  });
});
