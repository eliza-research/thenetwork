import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a fireproofer gig reads as labor_moving like a bricklayer gig", () => {
  expect(parseGigPosting("post a gig: need a fireproofer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need fireproofers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a fire-proofer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need fire-proofers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a fire proofer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need fire proofers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 fireproofers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two fire-proofers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a fireproofer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring fireproofers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 fireproofers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two fireproofers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for fireproofers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need fireproofing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need fire-proofing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need fire proofing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a bricklayer in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a fireproofer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three fireproofers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no fireproofers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no fireproofing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no fire-proofing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not fireproofing")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: fireproofers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fireproofers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fireproofers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a fireproofer is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a fire-proofer isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fireproofers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fireproofers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fireproofers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fireproofers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fireproofing is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fire-proofing isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fireproofing is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a fireprooferx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need fireproofingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a fireproof door in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need fire in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a fireproofer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need fireproofers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for fire-proofers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a fireproofer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring fireproofers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 fireproofers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two fireproofers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two fireproofers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a fireproofer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
