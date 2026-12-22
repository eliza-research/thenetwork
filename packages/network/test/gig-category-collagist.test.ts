import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a collagist gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a collagist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need collagists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a collage artist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a collage-artist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a collage maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a collage-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 collagists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two collage artists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need collage in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need collaging in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need collage making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need collage-making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need collage work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need collage-working in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a collagist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three collagists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no collagists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no collage needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no collaging needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no collage-making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not collage")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not collage-working").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a collagistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need collagex in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a collage-artistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a collage-makerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a collage-foo in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an artist in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a collagist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a collage artist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a collage-maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two collagists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a collagist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
