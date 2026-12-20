import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a dispatcher gig reads as writing_ops like an assistant gig", () => {
  expect(parseGigPosting("post a gig: need a dispatcher in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 dispatchers in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two dispatchers in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need an assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a dispatcher")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three dispatchers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no dispatchers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a dispatcherx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two dispatchers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a dispatcher?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
