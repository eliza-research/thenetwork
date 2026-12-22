import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a miniaturist gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a miniaturist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need miniaturists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a miniature painter in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need miniature painters in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a miniature-painter in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need miniature-painters in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 miniaturists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two miniature painters in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a miniaturist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: hiring miniaturists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: hiring 2 miniaturists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a miniature painter in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: looking for miniaturists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: looking for miniature painters in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need miniature painting in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need miniature-painting in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a miniaturist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three miniaturists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no miniaturists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no miniature painting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no miniature-painting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not miniature painting")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: miniaturists are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: miniaturists aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: miniaturists are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a miniaturist is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a miniature painter isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: miniature painting is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: miniature-painting isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: miniature painting is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a miniaturistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need miniature paintingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a miniature in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(isGigCommand("need a miniaturist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need miniaturists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for miniature-painters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a miniaturist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring miniaturists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 miniaturists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two miniaturists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two miniaturists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a miniaturist?")).toBe(false);
});

test("miniaturists named as the audience do not set the category", () => {
  expect(parseGigPosting("post a gig: need a helper to help three miniaturists in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: looking for three miniaturists in Brooklyn, $50/hr").category).toBe("creative");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
