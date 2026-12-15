import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a singular fisherman gig reads like a handyman gig", () => {
  expect(isGigCommand("need a fisherman in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a fisherman in Brooklyn, $50/hr")).toMatchObject({
    category: "labor_moving",
    skills: ["fishing"],
  });
  expect(parseGigPosting("need a fisherman in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("counted fishermen read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 fishermen in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 fishermen in Brooklyn, $50/hr")).toMatchObject({
    slots: 2,
    category: "labor_moving",
    skills: ["fishing"],
  });
  expect(isGigCommand("need two fishermen in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two fishermen in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("gig: 3 fishermen in Brooklyn, $50/hr").slots).toBe(3);
});

test("a fisherman offering services reads as a natural gig offerer", () => {
  expect(parseNaturalGigIntent("I'm a fisherman offering fishing trips this weekend")).toMatchObject({
    side: "offering",
    category: "labor_moving",
    skills: ["fishing"],
  });
});

test("questions, refusals, and lookalikes do not read as fisherman gigs", () => {
  expect(isGigCommand("need a fisherman in Brooklyn?")).toBe(false);
  expect(isGigCommand("Do you need two fishermen?")).toBe(false);
  expect(parseGigPosting("post a gig: need a photographer, no fisherman, in Brooklyn, $50/hr")).toMatchObject({
    category: "photography",
    skills: ["photography"],
  });
  expect(parseGigPosting("post a gig: not looking for a fisherman in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a fishermanx in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need a fisher in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2.5 fishermen in Brooklyn").slots).toBeUndefined();
});
