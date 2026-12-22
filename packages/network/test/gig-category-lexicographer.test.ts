import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a lexicographer gig reads as writing_ops like a transcriber gig", () => {
  expect(parseGigPosting("post a gig: need a lexicographer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 lexicographers in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two lexicographers in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need a lexicography in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need lexicographies in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need lexicography work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need lexicography-work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need lexicography working in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need lexicographywork in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need lexicography_work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need lexicographic work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need lexicographical-work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need lexicographer work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a transcriber in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a lexicographer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three lexicographers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no lexicographers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no lexicography needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no lexicography work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not lexicography work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not lexicography-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not lexicographywork").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not lexicography_work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not lexicographic work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a lexicographerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a lexicographyx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a lexicograph in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a lexicographer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two lexicographers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a lexicographer?")).toBe(false);
  expect(parseGigPosting("post a gig: need lexicographic sorting for our SKU list, $50/hr").category).not.toBe("writing_ops");
  expect(parseGigPosting("post a gig: need lexicographical ordering of product codes, $50/hr").category).not.toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 tutors, not lexicographic sorting")).toMatchObject({ category: "tutoring", slots: 2 });
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
