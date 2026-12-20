import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a mammalogist gig reads as labor_moving like an exterminator gig", () => {
  expect(parseGigPosting("post a gig: need a mammalogist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 mammalogists in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a counted mammalogist request reads as gig slots", () => {
  expect(isGigCommand("need two mammalogists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two mammalogists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
});

test("a mammalogist lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a mammalogistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need mammalogy help in Brooklyn, $50/hr").category).toBeUndefined();
});
