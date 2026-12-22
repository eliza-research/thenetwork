import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a linotypist gig reads as writing_ops like a transcriber gig", () => {
  expect(parseGigPosting("post a gig: need a linotypist in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 linotypists in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two linotypists in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need linotype in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need linotyping in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need linotype work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need linotype-work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need linotype working in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need linotypework in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need linotype_work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need linotyping work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need linotypist work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a transcriber in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a linotypist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three linotypists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no linotypists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no linotype needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no linotype work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not linotype work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not linotype-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not linotypework").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not linotype_work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not linotyping work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a linotypistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a linotypex in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a linotyp in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a linotypist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two linotypists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a linotypist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
