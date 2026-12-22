import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an inker gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need an inker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need inkers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a comic-inker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need comic-inkers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a comic inker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need comic inkers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 inkers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two comic-inkers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: hiring an inker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: hiring inkers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: hiring 2 inkers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two inkers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: looking for inkers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need inking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need comic-inking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need comic inking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an inker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three inkers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no inkers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no inking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no comic-inking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not inking")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: inkers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: inkers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: inkers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: an inker is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a comic-inker isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: inkers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: inkers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: inkers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: inkers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: inking is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: comic-inking isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: inking is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an inkerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need inkingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need ink in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need thinking in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need an inker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need inkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for comic-inkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring an inker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring inkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 inkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two inkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two inkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an inker?")).toBe(false);
});

test("never refusal frames for inkers", () => {
  expect(parseGigPosting("post a gig: inkers are never required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: inkers never needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: inking is never required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: inkers will never be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: inkers won't ever be required").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
