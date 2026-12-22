import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bellringer gig reads as event_staff like an usher gig", () => {
  expect(parseGigPosting("post a gig: need a bellringer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 bellringers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two bellringers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a bell-ringer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bell ringer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bell_ringer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 bell ringers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need bellringing in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need bell-ringing in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need bell ringing in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need bellringing work in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need bellringing-work in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need bellringing working in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need bellringingwork in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need bellringing_work in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need bellringer work in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need an usher in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a bellringer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three bellringers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no bellringers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no bellringing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no bellringing work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not bellringing")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not bellringing-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not bellringingwork").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not bellringing_work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not bell-ringing").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a bellringerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need bellringingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bell in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a bellringer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a bell-ringer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two bellringers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a bellringer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
