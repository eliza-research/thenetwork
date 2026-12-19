import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a horologist gig reads as labor_moving like a locksmith or mechanic gig", () => {
  expect(parseGigPosting("post a gig: need a horologist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need horologists in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a locksmith in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mechanic in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("horologist requests start gig intake and record counted slots", () => {
  expect(isGigCommand("need a horologist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 horologists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 horologists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two horologists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(isGigCommand("Do you need two horologists?")).toBe(false);
});

test("a horologist offering work reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a horologist offering watch repair")).toMatchObject({ side: "offering", category: "labor_moving" });
});

test("refused horologists and horologist audiences supply no category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a horologist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no horologists needed").category).toBeUndefined();
  expect(parseGigPosting("need a tutor to help three horologists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a horologistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
