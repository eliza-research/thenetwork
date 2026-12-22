import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tollkeeper gig reads as event_staff like a valet gig", () => {
  expect(parseGigPosting("post a gig: need a tollkeeper in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 tollkeepers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two tollkeepers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a toll-keeper in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a toll_keeper in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a toll keeper in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need tollkeeping in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need toll-keeping in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need tollkeeper work in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need toll-keeper-work in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need toll_keeper_working in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a valet in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a tollkeeper")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three tollkeepers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no tollkeepers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no tollkeeping needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no tollkeeper work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not tollkeeping")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not toll-keeper-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tollkeeperx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a toll in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a keeper in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a tollkeeper in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a toll-keeper in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two tollkeepers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a tollkeeper?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
