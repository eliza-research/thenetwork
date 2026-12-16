import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cowherd gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a cowherd in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 cowherds in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two cowherds in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a cowherd request starts a gig, a question or refusal does not supply the category", () => {
  expect(isGigCommand("need a cowherd in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 cowherds in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a cowherd?")).toBe(false);
  expect(parseGigPosting("post a gig: need a tutor, not a cowherd, $50/hr").category).toBe("tutoring");
});

test("a bare cow or a cowherd lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a cow in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a cowherdx in Brooklyn, $50/hr").category).toBeUndefined();
});
