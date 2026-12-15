import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a singular woodcutter gig reads like a handyman gig", () => {
  expect(isGigCommand("need a woodcutter in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a woodcutter in Brooklyn, $50/hr")).toMatchObject({
    category: "labor_moving",
    skills: ["woodcutting"],
  });
  expect(parseGigPosting("need a woodcutter in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("counted woodcutters read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 woodcutters in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 woodcutters in Brooklyn, $50/hr")).toMatchObject({
    slots: 2,
    category: "labor_moving",
    skills: ["woodcutting"],
  });
  expect(isGigCommand("need two woodcutters in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two woodcutters in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("gig: 3 woodcutters in Brooklyn, $50/hr").slots).toBe(3);
});

test("a woodcutter offering services reads as a natural gig offerer", () => {
  expect(parseNaturalGigIntent("I'm a woodcutter offering firewood cutting this weekend")).toMatchObject({
    side: "offering",
    category: "labor_moving",
    skills: ["woodcutting"],
  });
});

test("questions, refusals, and lookalikes do not read as woodcutter gigs", () => {
  expect(isGigCommand("need a woodcutter in Brooklyn?")).toBe(false);
  expect(isGigCommand("Do you need two woodcutters?")).toBe(false);
  expect(parseGigPosting("post a gig: need a photographer, no woodcutter, in Brooklyn, $50/hr")).toMatchObject({
    category: "photography",
    skills: ["photography"],
  });
  expect(parseGigPosting("post a gig: not looking for a woodcutter in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a woodcutterx in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need 2.5 woodcutters in Brooklyn").slots).toBeUndefined();
});
