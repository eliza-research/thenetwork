import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an insulator gig reads as labor_moving like an electrician or glazier gig", () => {
  expect(parseGigPosting("post a gig: need an insulator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 insulators in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need an electrician in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a glazier in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("insulation material and insulator lookalikes do not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need insulation in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an insulatorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});
