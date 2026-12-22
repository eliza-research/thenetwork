import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an organ builder gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need an organbuilder in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need organbuilders in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an organ builder in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an organ-builder in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 organ builders in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two organ builders in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need organbuilding in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need organ building in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need organ-building in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an organ builder")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three organ builders").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no organ builders needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no organbuilding needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no organ building needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not organ building")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not organ-building").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need an organbuilderx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need organ buildingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an organ in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a builder in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need an organ builder in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need an organbuilder in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two organ builders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an organ builder?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
