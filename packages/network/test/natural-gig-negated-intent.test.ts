import { describe, expect, test } from "vitest";
import { parseNaturalGigIntent } from "../src/gigs.ts";

describe("natural gig intent negation", () => {
  test("a refused gig search is not a seeking intent", () => {
    for (const phrase of [
      "I don't need a gig",
      "I'm not looking for gigs",
      "I do not want a paid gig",
      "not looking for a freelance gig",
      "I never want to make $500 this weekend",
    ]) {
      expect(parseNaturalGigIntent(phrase), phrase).toBeUndefined();
    }
  });

  test("a refused offering is not an offering intent", () => {
    expect(parseNaturalGigIntent("I'm not a photographer selling portraits")).toBeUndefined();
    expect(parseNaturalGigIntent("I'm a photographer not selling portraits")).toBeUndefined();
  });

  test("the unrefused forms still read as intent", () => {
    expect(parseNaturalGigIntent("I need a paid gig")).toMatchObject({ side: "seeking" });
    expect(parseNaturalGigIntent("looking for a freelance gig")).toMatchObject({ side: "seeking" });
    expect(parseNaturalGigIntent("I'm a photographer selling portraits")).toMatchObject({ side: "offering" });
  });

  test("a later unrefused mention wins over an earlier refused one", () => {
    expect(
      parseNaturalGigIntent("I don't need a gig this week. Actually I am looking for a paid gig next weekend"),
    ).toMatchObject({ side: "seeking" });
    expect(
      parseNaturalGigIntent("I am not only looking for gigs, I need gig work too"),
    ).toMatchObject({ side: "seeking" });
    expect(
      parseNaturalGigIntent("I don't need a gig today, but I need a gig tomorrow"),
    ).toMatchObject({ side: "seeking" });
  });
});
