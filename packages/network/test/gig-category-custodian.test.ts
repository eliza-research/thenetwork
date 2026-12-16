import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a custodian gig reads as labor_moving like a handyman or labor gig", () => {
  expect(parseGigPosting("post a gig: need a custodian in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 custodians in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("custodians count as gig slots and a refused custodian supplies neither category nor count", () => {
  expect(parseGigPosting("post a gig: need 2 custodians in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two custodians in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a custodian")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two custodians, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no custodians needed").category).toBeUndefined();
});

test("a singular custodian request starts a gig, a question does not", () => {
  expect(isGigCommand("need a custodian in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a custodian in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a custodian?")).toBe(false);
  expect(isGigCommand("Do you need two custodians?")).toBe(false);
});

test("custody and custodian lookalikes do not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need custody help in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a custodianx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
