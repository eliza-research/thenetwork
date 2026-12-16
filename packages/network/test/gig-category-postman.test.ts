import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a postman gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a postman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 postmen in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("counted postmen read as slots and reach gig intake", () => {
  expect(parseGigPosting("post a gig: need 2 postmen in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two postmen in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need a postman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 postmen in Brooklyn, $50/hr")).toBe(true);
});

test("a bare post or a postman lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a post in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a postmanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 postmenx in Brooklyn, $50/hr").category).toBeUndefined();
});
