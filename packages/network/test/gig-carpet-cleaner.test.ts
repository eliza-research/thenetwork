import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a carpet cleaner gig reads as labor_moving with a carpet_cleaning skill", () => {
  expect(isGigCommand("need a carpet cleaner in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a carpet cleaner in Brooklyn, $50/hr"))
    .toMatchObject({ title: "carpet cleaner", category: "labor_moving", skills: ["carpet_cleaning"] });
  expect(parseGigPosting("post a gig: need carpet cleaning in Brooklyn, $50/hr"))
    .toMatchObject({ category: "labor_moving", skills: ["carpet_cleaning"] });
});

test("a stated carpet cleaner count reads as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 carpet cleaners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two carpet cleaners in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 carpet cleaners in Brooklyn, $50/hr"))
    .toMatchObject({ slots: 2, category: "labor_moving", skills: ["carpet_cleaning"] });
  expect(parseGigPosting("post a gig: need two carpet cleaners in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: 2 carpet cleaners in Brooklyn, $50/hr").slots).toBe(2);
});

test("a carpet cleaner offering work reads as an offering", () => {
  expect(parseNaturalGigIntent("I'm a carpet cleaner offering carpet cleaning in Brooklyn"))
    .toMatchObject({ side: "offering", category: "labor_moving", skills: ["carpet_cleaning"] });
  expect(parseNaturalGigIntent("offering carpet cleaning in Brooklyn"))
    .toMatchObject({ side: "offering", category: "labor_moving", skills: ["carpet_cleaning"] });
});

test("questions, refusals, and lookalikes do not become carpet cleaner gigs", () => {
  expect(isGigCommand("Do you need a carpet cleaner?")).toBe(false);
  expect(isGigCommand("Do you need two carpet cleaners?")).toBe(false);
  expect(parseGigPosting("post a gig: need a cleaner in Brooklyn, $50/hr, not 2 carpet cleaners"))
    .toMatchObject({ title: "cleaner" });
  expect(parseGigPosting("post a gig: need a cleaner in Brooklyn, $50/hr, not 2 carpet cleaners").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a cleaner in Brooklyn, $50/hr, not 2 carpet cleaners").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr, no carpet cleaners"))
    .toMatchObject({ category: "photography", skills: ["photography"] });
  expect(parseNaturalGigIntent("I'm a carpet cleaner salesman offering vacuums in Brooklyn")).toBeUndefined();
  expect(parseGigPosting("post a gig: need a cleaner in Brooklyn, $50/hr").category).toBeUndefined();
});
