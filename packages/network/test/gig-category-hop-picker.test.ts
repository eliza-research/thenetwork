import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a hop picker gig reads as labor_moving like a gardener gig", () => {
  expect(parseGigPosting("post a gig: need a hop picker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hop pickers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a hop-picker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hop-pickers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a hoppicker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hoppickers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 hop pickers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two hop-pickers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a hop picker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring hop pickers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 hop pickers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for hop pickers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hop picking in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hop-picking in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hoppicking in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a hop picker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three hop pickers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no hop pickers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no hop picking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no hop-picking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not hop picking")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: hop pickers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hop pickers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hop pickers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a hop picker is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a hop-picker isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hop picking is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hop-picking isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hoppicking is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a hop pickerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need hop pickingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a hop in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a picker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a hop picker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need hop pickers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for hop-pickers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a hop picker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring hop pickers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 hop pickers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two hop pickers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two hop pickers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a hop picker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("postposed refusal without copula does not supply category", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, hop pickers not needed").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: hop pickers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hop pickers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hop pickers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hop pickers will not be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hop pickers won't be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, hop pickers will not be needed")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, hop pickers won't be required")).toMatchObject({ category: "tutoring", slots: 2 });
});
