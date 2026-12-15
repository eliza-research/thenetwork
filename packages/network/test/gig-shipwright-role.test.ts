import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a shipwright gig reads as labor_moving like a handyman gig", () => {
  expect(parseGigPosting("post a gig: need a shipwright in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need shipwrights in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("counted shipwrights read as gig slots, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 shipwrights in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two shipwrights in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 carpenters in Brooklyn, $50/hr").slots).toBe(2);
});

test("shipwright requests start gig intake like handyman requests", () => {
  expect(isGigCommand("need a shipwright in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 shipwrights in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two shipwrights in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two shipwrights?")).toBe(false);
});

test("a refused shipwright does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: no shipwrights needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a shipwright")).toMatchObject({ category: "tutoring", slots: 2 });
});

test("a shipwright offering repairs reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a shipwright offering boat repairs")).toMatchObject({ side: "offering", category: "labor_moving" });
});
