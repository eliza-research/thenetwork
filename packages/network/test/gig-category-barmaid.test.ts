import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a barmaid gig reads as event_staff", () => {
  expect(parseGigPosting("post a gig: need a barmaid in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bar-maid in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bar maid in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 barmaids in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two bar-maids in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need barmaiding in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need bar-maiding in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a barmaid")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three barmaids").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no barmaids needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no barmaiding needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not barmaiding")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need barmaidingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bar in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a barmaid in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a bar-maid in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two barmaids in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a barmaid?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a barback in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
