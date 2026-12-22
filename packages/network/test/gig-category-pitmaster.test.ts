import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a pitmaster gig reads as event_staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a pitmaster in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need pitmasters in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a pit-master in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a pit master in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 pitmasters in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two pit masters in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need pitmastering in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need pit-mastering in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need pit mastering in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a pitmaster")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three pitmasters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no pitmasters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no pitmastering needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not pitmastering")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: pitmasters are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: pitmasters aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: pitmasters are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: pitmastering is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: pit mastering isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: pit-mastering is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a pitmasterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need pitmasteringx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a pit in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a master in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a pitmaster in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need pitmasters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for pit masters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a pitmaster in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring pitmasters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 pitmasters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two pitmasters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two pitmasters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a pitmaster?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
