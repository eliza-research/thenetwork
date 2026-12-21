import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a compositor gig reads as writing_ops like a proofreader gig", () => {
  expect(parseGigPosting("post a gig: need a print compositor in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 print compositors in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two print compositors in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need a print compositor in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a proofreader in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a compositor")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three print compositors").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no print compositors needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a compositorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two print compositors in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a compositor?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("review spellings for compositor classify as writing_ops", () => {
  expect(parseGigPosting("post a gig: need a typesetter in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 typesetters in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
});

test("bare compositor (VFX sense) is not writing_ops", () => {
  expect(parseGigPosting("post a gig: need 2 compositors in Brooklyn, $50/hr").category).not.toBe("writing_ops");
});
