import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tradesman gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a tradesman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 tradesmen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two tradesmen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a tradesman request starts a gig command, a question does not", () => {
  expect(isGigCommand("need a tradesman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 tradesmen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a tradesman?")).toBe(false);
});

test("a refused tradesman and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a tradesman").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a trade in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tradesmanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tradesmenx in Brooklyn, $50/hr").category).toBeUndefined();
});
