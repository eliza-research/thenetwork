import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a home organizer / declutter gig reads as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a home organizer in Brooklyn, $40/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a professional organizer, $40/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: decluttering help in Brooklyn, $40/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need someone to organize my closet, $40/hr").category).toBe("labor_moving");
  expect(parseGigPosting("need 2 home organizers in Brooklyn, $40/hr").slots).toBe(2);
  expect(isGigCommand("I need a home organizer in Brooklyn, $40/hr")).toBe(true);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need an event organizer, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bookseller, $50/hr").category).toBeUndefined();
});
