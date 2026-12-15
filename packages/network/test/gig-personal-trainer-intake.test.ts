import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("personal trainer requests reach gig intake, singular and counted", () => {
  expect(isGigCommand("need a personal trainer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a personal trainer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 personal trainers in Brooklyn, $50/hr")).toBe(true);
});

test("counted personal trainers read as gig slots, digit and spelled", () => {
  expect(parseGigPosting("post a gig: need 2 personal trainers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two personal trainers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("gig: 3 personal trainers in Brooklyn, $50/hr").slots).toBe(3);
});

test("a personal-trainer question or lookalike is not a gig command", () => {
  expect(isGigCommand("need a personal trainer in Brooklyn?")).toBe(false);
  expect(isGigCommand("need a personal trainerx in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 personal trainerx in Brooklyn, $50/hr").slots).toBeUndefined();
});
