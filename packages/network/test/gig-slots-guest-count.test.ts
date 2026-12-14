import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a guest count is not the gig slot count", () => {
  expect(parseGigPosting("need a bartender in Brooklyn for 20 people, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("need a bartender in Brooklyn for a party of twenty people, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("need a caterer in Brooklyn serving 50 people, $40/hr").slots).toBeUndefined();
});

test("a stated people headcount still reads as slots", () => {
  expect(parseGigPosting("need 20 people to move furniture in Brooklyn, $30/hr").slots).toBe(20);
  expect(parseGigPosting("looking for 3 people to help move in Brooklyn, $30/hr").slots).toBe(3);
  expect(parseGigPosting("need 2 movers in Brooklyn for 20 people, $30/hr").slots).toBe(2);
});

test("an existing team size is not the gig slot count", () => {
  expect(parseGigPosting("need a bartender in Brooklyn, join our team of 5 people, 2 slots, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need a bartender in Brooklyn, our staff of 8 people needs help, $50/hr").slots).toBeUndefined();
});

test("a taught or trained audience is not the gig slot count", () => {
  expect(parseGigPosting("need a tutor in Brooklyn, teach 10 people, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("need a tutor in Brooklyn, training 20 people, 2 slots, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need 2 tutors in Brooklyn, $50/hr").slots).toBe(2);
});

test("a catered or up-to audience is not the gig slot count", () => {
  expect(parseGigPosting("need a caterer in Brooklyn catering to 50 people, $40/hr").slots).toBeUndefined();
  expect(parseGigPosting("need a bartender in Brooklyn for up to 20 people, $50/hr").slots).toBeUndefined();
});
