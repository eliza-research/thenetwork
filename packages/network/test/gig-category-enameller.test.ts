import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an enameller gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need an enameller in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an enameler in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 enamellers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two enamelers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need enamelling in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need enameling in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an illustrator in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an enameller")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three enamellers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no enamellers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no enamelling needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no enameling needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, no enamelling needed")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need an enamellerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need enamellingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need enamel in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two enamellers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an enameller?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
