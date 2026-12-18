import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tsuzumiist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a tsuzumiist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tsuzumiists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 1 tsuzumiist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
  expect(parseGigPosting("post a gig: need two tsuzumiists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a tsuzumiist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three tsuzumiists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no tsuzumiists needed").category).toBeUndefined();
  expect(isGigCommand("need two tsuzumiists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two tsuzumiists?")).toBe(false);
  expect(isGigCommand("We don't need a tsuzumiist in Brooklyn, $50/hr")).toBe(false);
});

test("a bare tsuzumi or a tsuzumiist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a tsuzumi in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tsuzumiistx in Brooklyn, $50/hr").category).toBeUndefined();
});
