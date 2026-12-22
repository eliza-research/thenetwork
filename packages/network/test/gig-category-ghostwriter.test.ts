import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a ghostwriter gig reads as writing_ops like a writer gig", () => {
  expect(parseGigPosting("post a gig: need a ghostwriter in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 ghostwriters in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two ghostwriters in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need a ghost-writer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a ghost writer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a ghost_writer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need ghostwriting in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need ghost-writing in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need ghostwriting work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need ghostwriting-work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need ghostwriting working in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need ghostwritingwork in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need ghostwriting_work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need ghostwriter work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a ghostwritten memoir in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need someone to ghostwrite a memoir in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a ghostwriter")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three ghostwriters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no ghostwriters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ghostwriting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ghostwriting work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not ghostwriting")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not ghostwriting-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not ghostwritingwork").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not ghostwriting_work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not ghost-writing").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a ghostwriterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need ghostwritingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ghost in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a ghostwriter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a ghost-writer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two ghostwriters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a ghostwriter?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a copywriter in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
