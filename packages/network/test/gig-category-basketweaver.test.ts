import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a basket weaver gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a basket weaver in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a basketweaver in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 basket weavers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two basket-weavers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a basket weaver")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three basket weavers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no basket weavers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a basketweaverx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two basket weavers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a basket weaver?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("basket weaving/basketry activity forms are creative (review)", () => {
  expect(parseGigPosting("post a gig: need basket weaving in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need basketry in Brooklyn, $50/hr").category).toBe("creative");
});
