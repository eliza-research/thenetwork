import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a dog trainer gig reads as general_task with its counted slots, like other pet/trade gigs", () => {
  const one = parseGigPosting("post a gig: need a dog trainer in Brooklyn, $60/hr");
  expect(one.category).toBe("general_task");
  const counted = parseGigPosting("post a gig: need 2 dog trainers in Brooklyn, $60/hr");
  expect(counted.category).toBe("general_task");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two dog trainers in Brooklyn, $60/hr").slots).toBe(2);
});

test("dog trainer requests reach gig intake, singular and counted", () => {
  expect(isGigCommand("need a dog trainer in Brooklyn, $60/hr")).toBe(true);
  expect(isGigCommand("need 2 dog trainers in Brooklyn, $60/hr")).toBe(true);
});

test("a dog trainer offering dog training reads as an offering", () => {
  const intent = parseNaturalGigIntent("I'm a dog trainer offering dog training in Brooklyn, $60/hr");
  expect(intent?.side).toBe("offering");
  expect(intent?.category).toBe("general_task");
});

test("a bare trainer or a dog-trainer lookalike is unchanged", () => {
  expect(parseGigPosting("post a gig: need a trainer in Brooklyn, $60/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a dog trainerx in Brooklyn, $60/hr").category).toBeUndefined();
});
