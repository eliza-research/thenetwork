import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bonnetmaker gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a bonnetmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need bonnetmakers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a bonnet maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a bonnet-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bonnet makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two bonnet makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need bonnetmaking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need bonnet making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need bonnet-making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a bonnet maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three bonnet makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no bonnet makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no bonnetmaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no bonnet making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: bonnet making is not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: bonnetmaking isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a bonnet maker is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: bonnet makers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: bonnetmakers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not bonnet making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not bonnet-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a bonnetmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need bonnet makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bonnet in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a bonnet maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a bonnetmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two bonnet makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a bonnet maker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
