import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a viticulturist gig reads as labor_moving like an arborist gig", () => {
  expect(parseGigPosting("post a gig: need a viticulturist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 viticulturists in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an arborist in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a counted viticulturist request reads as gig slots", () => {
  expect(isGigCommand("need two viticulturists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two viticulturists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
});

test("a viticulturist lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a viticulturistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need viticulture help in Brooklyn, $50/hr").category).toBeUndefined();
});
