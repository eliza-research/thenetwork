import { describe, expect, test } from "vitest";
import { resolveCity } from "../src/cities.ts";

// A city the sender rules out is not the city they mean: posting, gig and
// exchange intake all fall back to resolveCity on the whole message, so a
// refused mention must not win over the stated city (or stand alone).
describe("resolveCity refused city mention", () => {
  test("a refused city does not beat the stated city", () => {
    expect(resolveCity("not in San Francisco, in New York")).toBe("nyc");
    expect(resolveCity("in New York, not San Francisco")).toBe("nyc");
    expect(resolveCity("not San Francisco, New York")).toBe("nyc");
  });

  test("a city that is only refused resolves to nothing", () => {
    expect(resolveCity("never in San Francisco")).toBeUndefined();
    expect(resolveCity("not based in San Francisco")).toBeUndefined();
  });

  test("stated cities still resolve, first stated first", () => {
    expect(resolveCity("in San Francisco")).toBe("sf");
    expect(resolveCity("San Francisco")).toBe("sf");
    expect(resolveCity("from New York to San Francisco")).toBe("nyc");
    expect(resolveCity("not only San Francisco but also New York")).toBe("sf");
  });
});
