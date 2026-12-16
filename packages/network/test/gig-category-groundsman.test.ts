import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a groundsman gig reads as labor_moving like a handyman or mover gig", () => {
  expect(parseGigPosting("post a gig: need a groundsman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 groundsmen in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("groundsman requests start gig intake and counted ones read their slots", () => {
  expect(isGigCommand("need a groundsman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 groundsmen in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 groundsmen in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two groundsmen in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need a groundsman?")).toBe(false);
});

test("a groundsman lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a groundsmanx in Brooklyn, $50/hr").category).toBeUndefined();
});
