import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a histotechnologist gig reads as writing_ops, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a histotechnologist in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 histotechnologists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
  expect(isGigCommand("need two histotechnologists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two histotechnologists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
});

test("the requested count belongs to the worker role for histotechnologists", () => {
  expect(parseGigPosting("not two histotechnologists, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three histotechnologists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two histotechnologists?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
