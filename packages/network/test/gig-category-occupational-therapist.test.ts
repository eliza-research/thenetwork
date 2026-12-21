import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a occupational therapist gig reads as writing_ops, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need an occupational therapist in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 occupational therapists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
  expect(isGigCommand("need two occupational therapists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two occupational therapists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
});

test("the requested count belongs to the worker role for occupational therapists", () => {
  expect(parseGigPosting("not two occupational therapists, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three occupational therapists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two occupational therapists?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
