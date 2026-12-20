import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a court reporter gig reads as writing_ops like a transcriber gig", () => {
  expect(parseGigPosting("post a gig: need a court reporter in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 court reporters in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two court reporters in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need a transcriber in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a court reporter")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three court reporters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no court reporters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a court reporterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two court reporters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a court reporter?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need an assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("alternate spelling: court-reporter(s)", () => {
  expect(parseGigPosting("post a gig: need a court-reporter in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 court-reporters in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two court-reporters in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
});
