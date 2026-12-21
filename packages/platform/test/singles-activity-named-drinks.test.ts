import { describe, expect, test } from "vitest";
import { eventPassesRedLines, inferSinglesActivityKind } from "../src/external-recs/events.ts";

const startsAt = Date.parse("2026-12-22T17:00:00Z");
const candidate = (title: string) => ({
  title,
  summary: "Meet other singles in person.",
  venue: "Community Hall",
  startsAt,
});

describe("named brunch drinks and sober red lines", () => {
  test.each([
    "Bottomless Mimosa Singles Brunch",
    "Champagne Toast Singles Social",
    "Margarita Singles Mixer",
    "Prosecco Singles Social",
    "Aperol Spritz Singles Social",
  ])("%s is a drinks event refused for strict sober and non-drinker members", (title) => {
    expect(inferSinglesActivityKind(title)).toBe("drinks");
    expect(eventPassesRedLines(candidate(title), { strictSober: true }, "nyc")).toBe(false);
    expect(eventPassesRedLines(candidate(title), { nonDrinker: true }, "nyc")).toBe(false);
  });

  test.each([
    "Virgin Margarita Singles Social",
    "Alcohol-Free Champagne Singles Social",
    "Mocktail Singles Social",
    "Coffee Singles Social",
  ])("%s stays allowed for strict sober members", (title) => {
    expect(inferSinglesActivityKind(title)).toBe("coffee");
    expect(eventPassesRedLines(candidate(title), { strictSober: true }, "nyc")).toBe(true);
  });
});
