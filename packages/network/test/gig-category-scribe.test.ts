import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a scribe gig reads as writing_ops like a transcriber gig", () => {
  expect(parseGigPosting("post a gig: need a scribe in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 scribes in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two scribes in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need scribing in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need scribal work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need scribe work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need scribe-work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need scribe working in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need scribework in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need scribe_work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need scribing-work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a transcriber in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a scribe")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three scribes").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no scribes needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no scribing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no scribe work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not scribe work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not scribe-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not scribework").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not scribe_work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not scribal work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a scribex in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need scribingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a scrib in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a scribe in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two scribes in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a scribe?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
