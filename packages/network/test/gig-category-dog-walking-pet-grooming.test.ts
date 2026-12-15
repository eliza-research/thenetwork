import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("dog walker and pet/dog groomer gigs read as general_task with their stated count", () => {
  expect(parseGigPosting("post a gig: need a dog walker in Brooklyn, $25/hr").category).toBe("general_task");
  expect(parseGigPosting("post a gig: need 2 dog walkers in Brooklyn, $25/hr")).toMatchObject({ category: "general_task", slots: 2 });
  expect(parseGigPosting("post a gig: need two dog walkers in Brooklyn, $25/hr")).toMatchObject({ category: "general_task", slots: 2 });
  expect(parseGigPosting("post a gig: need a pet groomer in Brooklyn, $40/hr").category).toBe("general_task");
  expect(parseGigPosting("post a gig: need 2 pet groomers in Brooklyn, $40/hr")).toMatchObject({ category: "general_task", slots: 2 });
  expect(parseGigPosting("post a gig: need a dog groomer in Brooklyn, $40/hr").category).toBe("general_task");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("groomer and counted dog-walker requests start a gig; questions do not", () => {
  expect(isGigCommand("need a pet groomer in Brooklyn, $40/hr")).toBe(true);
  expect(isGigCommand("need a dog groomer in Brooklyn, $40/hr")).toBe(true);
  expect(isGigCommand("need two pet groomers in Brooklyn, $40/hr")).toBe(true);
  expect(isGigCommand("need 2 dog walkers in Brooklyn, $25/hr")).toBe(true);
  expect(isGigCommand("Do you need a pet groomer?")).toBe(false);
});

test("a pet groomer offering grooming reads as a gig offering", () => {
  expect(parseNaturalGigIntent("I'm a pet groomer offering pet grooming")).toMatchObject({ side: "offering", category: "general_task" });
});

test("lookalikes do not read as dog-walking or grooming roles", () => {
  expect(parseGigPosting("post a gig: need a groomerx in Brooklyn, $40/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a photographer for dog walking in Brooklyn, $50/hr").category).toBe("photography");
});
