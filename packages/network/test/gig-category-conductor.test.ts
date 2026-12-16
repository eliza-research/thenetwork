import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a conductor gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a conductor in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 conductors in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a stated conductor count reads as gig slots", () => {
  expect(parseGigPosting("post a gig: need 2 conductors in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two conductors in Brooklyn, $50/hr").slots).toBe(2);
});

test("asking for a conductor starts a gig, asking about one does not", () => {
  expect(isGigCommand("need a conductor in Brooklyn")).toBe(true);
  expect(isGigCommand("looking for 2 conductors in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need a conductor?")).toBe(false);
});

test("a refused conductor does not set the category or the slots", () => {
  const draft = parseGigPosting("post a gig: need 2 bartenders, not 3 conductors, in Brooklyn, $50/hr");
  expect(draft.category).toBe("event_staff");
  expect(draft.slots).toBe(2);
});

test("a conductor lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a conductorx in Brooklyn, $50/hr").category).toBeUndefined();
});
