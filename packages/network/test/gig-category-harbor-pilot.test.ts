import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a harbor pilot gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a harbor pilot in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need harbor pilots in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a harbour pilot in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a harbor-pilot in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 harbor pilots in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two harbor pilots in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need harbor piloting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need harbour piloting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need harbor-piloting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a harbor pilot")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three harbor pilots").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no harbor pilots needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no harbor piloting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no harbour piloting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not harbor piloting")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not harbor-piloting").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a harbor pilotx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need harbor pilotingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a harbor in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a pilot in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a harbor pilot in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a harbour-pilot in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two harbor pilots in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a harbor pilot?")).toBe(false);
});

test("hiring and postposed-refusal harbor pilot forms", () => {
  expect(isGigCommand("hiring a harbor pilot in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring harbor pilots in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: harbor pilots are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: harbor piloting is not needed").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
