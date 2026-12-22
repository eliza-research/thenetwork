import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a nurseryman gig reads as labor_moving like a gardener gig", () => {
  expect(parseGigPosting("post a gig: need a nurseryman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need nurserymen in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a nursery-man in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need nursery-men in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a nursery man in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need nursery men in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 nurserymen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two nursery-men in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a nurseryman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring nurserymen in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 nurserymen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two nurserymen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for nurserymen in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need nursery work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need nursery-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need nurseryworking in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need nursery-working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a nurseryman")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three nurserymen").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper for two nurserymen").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper for two nurserymen").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper for nurserymen").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no nurserymen needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no nursery work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no nursery-working needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not nursery work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: nurserymen are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: nurserymen aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: nurserymen are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a nurseryman is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a nursery-man isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: nurserymen not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: nurserymen no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: nurserymen will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: nurserymen won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: three nurserymen in Brooklyn aren't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a nursery-man in Brooklyn isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: nursery work is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: nursery work in Brooklyn is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: nursery-working isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: nurseryworking is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a nurserymanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need nurseryworkx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a nursery in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a man in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a nurseryman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need nurserymen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for nursery-men in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a nurseryman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring nurserymen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 nurserymen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two nurserymen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two nurserymen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a nurseryman?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
