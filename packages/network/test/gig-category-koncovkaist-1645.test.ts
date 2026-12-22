import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a koncovkaist gig reads as creative, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a koncovkaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 koncovkaists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(isGigCommand("need two koncovkaists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two koncovkaists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("the requested count belongs to the worker role for koncovkaists", () => {
  expect(parseGigPosting("not two koncovkaists, need three florists")).toMatchObject({ slots: 3, category: "creative" });
  expect(parseGigPosting("need a florist to help three koncovkaists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two koncovkaists?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
