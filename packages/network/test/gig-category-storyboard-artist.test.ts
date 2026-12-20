import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a storyboard artist gig reads as creative, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a storyboard artist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 storyboard artists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(isGigCommand("need two storyboard artists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two storyboard artists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("the requested count belongs to the worker role for storyboard artists", () => {
  expect(parseGigPosting("not two storyboard artists, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three storyboard artists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two storyboard artists?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
