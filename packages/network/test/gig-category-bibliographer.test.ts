import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bibliographer gig reads as writing_ops like a transcriber gig", () => {
  expect(parseGigPosting("post a gig: need a bibliographer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 bibliographers in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two bibliographers in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need a bibliography in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need bibliographies in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need bibliography work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need bibliography-work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need bibliography working in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need bibliographywork in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need bibliography_work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need bibliographic work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need bibliographical-work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need bibliographer work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a transcriber in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a bibliographer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three bibliographers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no bibliographers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no bibliography needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no bibliography work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not bibliography work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not bibliography-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not bibliographywork").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not bibliography_work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not bibliographic work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a bibliographerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bibliographyx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a biblio in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a bibliographer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two bibliographers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a bibliographer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
