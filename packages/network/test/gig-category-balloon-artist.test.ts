import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a balloon artist gig reads as creative, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a balloon artist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 balloon artists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(isGigCommand("need two balloon artists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two balloon artists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("the requested count belongs to the worker role for balloon artists", () => {
  expect(parseGigPosting("not two balloon artists, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three balloon artists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two balloon artists?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
