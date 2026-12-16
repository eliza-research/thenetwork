import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a swineherd gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a swineherd in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 swineherds in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two swineherds in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a swineherd request starts a gig, a question or refusal does not supply the category", () => {
  expect(isGigCommand("need a swineherd in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 swineherds in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a swineherd?")).toBe(false);
  expect(parseGigPosting("post a gig: need a tutor, not a swineherd, $50/hr").category).toBe("tutoring");
});

test("bare swine or a swineherd lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need swine in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a swineherdx in Brooklyn, $50/hr").category).toBeUndefined();
});
