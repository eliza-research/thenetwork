import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a balloon artist gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need a balloon artist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a balloon-artist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 balloon artists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two balloon artists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need balloon art in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need balloon-art in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need balloon twisting in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need balloon-twisting in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need balloon artist work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need balloon-artist-work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need balloon artist working in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a balloon twister in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 balloon twisters in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two balloon twisters in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a balloon artist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three balloon artists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no balloon artists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no balloon art needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no balloon twisting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no balloon artist work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not balloon art")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not balloon-twisting").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not balloon artist work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a balloon artistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need balloon artx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a balloon in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no balloon twisters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a balloon twister")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a balloon twisterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a balloon twister in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a balloon artist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a balloon-artist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two balloon artists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a balloon artist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
