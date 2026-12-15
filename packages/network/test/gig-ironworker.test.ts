import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("an ironworker gig starts intake and reads as labor_moving like a handyman gig", () => {
  expect(isGigCommand("need an ironworker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for an ironworker in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need an ironworker in Brooklyn, $50/hr")).toMatchObject({
    title: "ironworker", category: "labor_moving", area: "brooklyn",
  });
  expect(parseNaturalGigIntent("I'm an ironworker offering steelwork")).toMatchObject({
    side: "offering", category: "labor_moving",
  });
});

test("counted ironworkers read as gig slots, digit or spelled", () => {
  expect(isGigCommand("need 2 ironworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two ironworkers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 ironworkers in Brooklyn, $50/hr")).toMatchObject({
    category: "labor_moving", slots: 2,
  });
  expect(parseGigPosting("need two freelance ironworkers in Brooklyn, $50/hr")).toMatchObject({
    category: "labor_moving", slots: 2,
  });
});

test("a refused or merely mentioned ironworker role does not take over the gig", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not ironworkers, in Brooklyn, $50/hr")).toMatchObject({
    category: "tutoring", slots: 2,
  });
  expect(parseGigPosting("post a gig: no ironworkers needed").category).toBeUndefined();
  expect(parseGigPosting("need a tutor for ironworkers in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(isGigCommand("Do you need two ironworkers?")).toBe(false);
});
