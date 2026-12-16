import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a warehouseman gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a warehouseman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 warehousemen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two warehousemen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a warehouseman request starts a gig command, a question does not", () => {
  expect(isGigCommand("need a warehouseman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 warehousemen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a warehouseman?")).toBe(false);
});

test("a refused warehouseman and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a warehouseman").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a warehouse in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a warehousemanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 warehousemenx in Brooklyn, $50/hr").category).toBeUndefined();
});
