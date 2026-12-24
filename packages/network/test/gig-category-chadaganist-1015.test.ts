import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a chadaganist gig reads as creative, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a chadaganist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 chadaganists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(isGigCommand("need two chadaganists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two chadaganists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("the requested count belongs to the worker role for chadaganists", () => {
  expect(parseGigPosting("not two chadaganists, need three florists")).toMatchObject({ slots: 3, category: "creative" });
  expect(parseGigPosting("need a florist to help three chadaganists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two chadaganists?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
