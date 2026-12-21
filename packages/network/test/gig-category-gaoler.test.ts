import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a gaoler gig reads as event_staff like a security guard gig", () => {
  expect(parseGigPosting("post a gig: need a gaoler in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 gaolers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two jailers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need jail keeping in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need gaol keeping in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a security guard in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a gaoler")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three gaolers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no gaolers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a gaolerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a jail in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two gaolers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a gaoler?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bouncer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
