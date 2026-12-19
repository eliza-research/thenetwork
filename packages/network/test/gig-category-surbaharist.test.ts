import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a surbaharist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a surbaharist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 surbaharists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a surbaharist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a surbaharistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("counted and spelled surbaharist requests carry their slot count", () => {
  expect(parseGigPosting("post a gig: need 2 surbaharists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two surbaharists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 1 surbaharist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
});

test("a refused surbaharist request does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: not two surbaharists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no surbaharists needed").category).toBeUndefined();
});

test("a surbaharist request starts a gig, a question does not", () => {
  expect(isGigCommand("need a surbaharist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 surbaharists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a surbaharist?")).toBe(false);
  expect(isGigCommand("We don't need a surbaharist in Brooklyn, $50/hr")).toBe(false);
});
