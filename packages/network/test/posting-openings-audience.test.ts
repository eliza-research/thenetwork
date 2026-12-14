import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("an audience size is not the posting opening count", () => {
  expect(parsePosting("We're hiring an event coordinator for 200 people, $70k-$90k, onsite in Brooklyn").openings).toBeUndefined();
  expect(parsePosting("We're hiring a caterer serving 50 people, $60k-$80k, onsite in Brooklyn").openings).toBeUndefined();
  expect(parsePosting("We're hiring a venue manager for a party of 300 people, $70k-$90k, onsite in Brooklyn").openings).toBeUndefined();
});

test("a stated people headcount still reads as openings", () => {
  expect(parsePosting("We're hiring 20 people, $70k-$90k, onsite in Brooklyn").openings).toBe(20);
  expect(parsePosting("We're hiring an event coordinator, 2 openings, for 200 people, $70k-$90k, onsite in Brooklyn").openings).toBe(2);
});

test("an existing team size is not the posting opening count", () => {
  expect(parsePosting("We're hiring an engineer to join our team of 5 people, 2 openings, $70k-$90k, onsite in Brooklyn").openings).toBe(2);
  expect(parsePosting("We're hiring an engineer, our staff of 8 people is growing, $70k-$90k, onsite in Brooklyn").openings).toBeUndefined();
});

test("a taught or trained audience is not the posting opening count", () => {
  expect(parsePosting("We're hiring a tutor teaching 10 people, $60k-$80k, onsite in Brooklyn").openings).toBeUndefined();
  expect(parsePosting("We're hiring a trainer, training 20 people, 2 openings, $60k-$80k, onsite in Brooklyn").openings).toBe(2);
});
