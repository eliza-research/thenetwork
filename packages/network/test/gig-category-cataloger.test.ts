import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cataloger gig reads as writing_ops like a bookkeeper gig", () => {
  expect(parseGigPosting("post a gig: need a cataloger in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 catalogers in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two catalogers in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need a cataloguer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 cataloguers in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need cataloging help in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need cataloguing help in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need cataloger work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need cataloger-work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need cataloger working in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need catalogerwork in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need cataloger_work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need cataloguer work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need cataloguer-work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a bookkeeper in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a cataloger")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three catalogers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no catalogers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no cataloging needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no cataloger work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not cataloging")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not cataloger-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not catalogerwork").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not cataloger_work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a catalogerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a catalog in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a cataloger in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a cataloguer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two catalogers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a cataloger?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
