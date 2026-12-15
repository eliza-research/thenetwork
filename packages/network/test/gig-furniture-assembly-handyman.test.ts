import { describe, expect, test } from "vitest";
import { parseNaturalGigIntent } from "../src/gigs.ts";

describe("furniture assembly and handyman work/help gig offerings", () => {
  test.each([
    "offering furniture assembly in Brooklyn, $50/hr",
    "offering furniture assembly services in Brooklyn, $50/hr",
    "available for furniture assembly in Brooklyn, $50/hr",
    "offering handyman work in Brooklyn, $50/hr",
    "offering handyman help in Brooklyn, $50/hr",
  ])("reads %s as an offering", (phrase) => {
    expect(parseNaturalGigIntent(phrase)).toMatchObject({
      side: "offering",
      category: "labor_moving",
    });
  });

  test("bare furniture goods stay unread", () => {
    expect(
      parseNaturalGigIntent("offering furniture in Brooklyn, $50/hr"),
    ).toBeUndefined();
  });
});
