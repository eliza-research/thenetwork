import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an oxherd gig reads as labor_moving like a handyman or mover gig", () => {
  expect(parseGigPosting("post a gig: need an oxherd in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 oxherds in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two oxherds in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(isGigCommand("need an oxherd in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 oxherds in Brooklyn, $50/hr")).toBe(true);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need an oxkeeper in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("Do you need an oxherd?")).toBe(false);
});
