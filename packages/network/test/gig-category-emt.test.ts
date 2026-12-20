import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an EMT gig reads as event_staff like a security guard or bouncer gig", () => {
  expect(parseGigPosting("post a gig: need an EMT in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 EMTs in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two EMTs in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a security guard in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bouncer in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an EMT")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three EMTs").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no EMTs needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an EMTx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need empty boxes in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two EMTs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an EMT?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("alternate spelling: emergency medical technician(s)", () => {
  expect(parseGigPosting("post a gig: need a emergency medical technician in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 emergency medical technicians in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two emergency medical technicians in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
});
