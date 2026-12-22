import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a watercolorist gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a watercolorist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need watercolorists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a watercolourist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a water colorist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a water-colorist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a water-colourist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 watercolorists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two watercolourists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need watercolors in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need watercolours in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need water-colors in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need watercolor artwork in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need watercolour artworks in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need water-color artwork in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a watercolorist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three watercolorists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no watercolorists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no watercolors needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no watercolor artwork needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not watercolors")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not water-color artwork").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a watercoloristx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need watercolorsx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need water in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a watercolorist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a water-colourist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two watercolorists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a watercolorist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
