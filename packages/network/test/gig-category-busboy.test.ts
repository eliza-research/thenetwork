import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a busboy gig reads as event_staff", () => {
  expect(parseGigPosting("post a gig: need a busboy in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bus-boy in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a busgirl in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 busboys in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two bus-girls in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need table-bussing in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need bussing tables in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a busser in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 bussers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two bussers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a busboy")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three busboys").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no busboys needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no table-bussing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not bussing tables")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need busboyx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need bussing in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no bussers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a busser")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need busserx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a busperson in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 buspeople in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two buspeople in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: no buspeople needed").category).toBeUndefined();
  expect(isGigCommand("need a busperson in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a busser in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a busboy in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two busboys in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a busboy?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a waitress in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
