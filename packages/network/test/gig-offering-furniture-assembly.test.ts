import { expect, test } from "vitest";
import { parseNaturalGigIntent } from "../src/gigs.ts";

test("furniture assembly offers read as gig offerings like handyman services", () => {
  for (const phrase of [
    "offering furniture assembly in Brooklyn, $50/hr",
    "offering furniture assembly services in Brooklyn, $50/hr",
    "available for furniture assembly in Brooklyn, $50/hr",
    "offering handyman work in Brooklyn, $50/hr",
    "offering handyman help in Brooklyn, $50/hr",
    "offering handyman services in Brooklyn, $50/hr",
    "available for handyman in Brooklyn, $50/hr",
  ]) {
    expect(parseNaturalGigIntent(phrase), phrase).toMatchObject({ side: "offering", category: "labor_moving" });
  }
});

test("selling furniture itself is not a gig offering", () => {
  expect(parseNaturalGigIntent("offering furniture in Brooklyn, $50/hr")).toBeUndefined();
  expect(parseNaturalGigIntent("selling furniture in Brooklyn, $500")).toBeUndefined();
});
