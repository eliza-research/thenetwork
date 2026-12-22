import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a set designer gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a set designer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need set designers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a set-designer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need set-designers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 set designers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two set-designers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a set designer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: hiring set designers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: hiring 2 set designers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two set designers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: looking for set designers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need set design in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need set-design in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need set designing in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need set-designing in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("hiring set designers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a designer in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need designers in Brooklyn, $50/hr").category).toBe("dev_design");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a set designer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three set designers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no set designers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no set design needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no set-designing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not set design")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: set designers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: set designers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: set designers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a set designer is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a set-designer isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: set designers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: set designers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: set designers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: set designers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: set design is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: set-designing isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: set designing is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a set designerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need set designx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a set in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a set designer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need set designers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for set-designers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a set designer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring set designers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 set designers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two set designers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two set designers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a set designer?")).toBe(false);
});

test("audience-only set designers do not set the category", () => {
  expect(parseGigPosting("post a gig: need a helper for two set designers").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
