import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a notary gig reads as writing_ops, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a notary in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 notaries in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
  expect(isGigCommand("need two notaries in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two notaries in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
});

test("the requested count belongs to the worker role for notaries", () => {
  expect(parseGigPosting("not two notaries, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three notaries").slots).toBeUndefined();
  expect(isGigCommand("Do you need two notaries?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
