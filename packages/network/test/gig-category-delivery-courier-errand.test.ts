import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a courier or delivery driver gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a courier in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 couriers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a delivery driver in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 delivery drivers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("an errand runner gig reads as general_task with its stated count", () => {
  expect(parseGigPosting("post a gig: need an errand runner in Brooklyn, $50/hr").category).toBe("general_task");
  expect(parseGigPosting("post a gig: need 2 errand runners in Brooklyn, $50/hr")).toMatchObject({ category: "general_task", slots: 2 });
});

test("delivery roles start a gig and offer naturally like a mover", () => {
  expect(isGigCommand("need a courier in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a delivery driver in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need an errand runner in Brooklyn, $50/hr")).toBe(true);
  expect(parseNaturalGigIntent("I'm a courier offering delivery services")).toMatchObject({ side: "offering", category: "labor_moving" });
  expect(parseNaturalGigIntent("I'm an errand runner offering errand services")).toMatchObject({ side: "offering", category: "general_task" });
});

test("lookalikes do not read as delivery roles", () => {
  expect(parseGigPosting("post a gig: need a courierx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a photographer for photo delivery in Brooklyn, $50/hr").category).toBe("photography");
});
