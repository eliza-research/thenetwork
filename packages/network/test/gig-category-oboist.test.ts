import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an oboist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need an oboist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 oboists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a stated oboist count reads as gig slots", () => {
  expect(parseGigPosting("post a gig: need 2 oboists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two oboists in Brooklyn, $50/hr").slots).toBe(2);
});

test("asking for an oboist starts a gig, asking about one does not", () => {
  expect(isGigCommand("need an oboist in Brooklyn")).toBe(true);
  expect(isGigCommand("looking for 2 oboists in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need an oboist?")).toBe(false);
});

test("a refused oboist does not set the category or the slots", () => {
  const draft = parseGigPosting("post a gig: need 2 bartenders, not 3 oboists, in Brooklyn, $50/hr");
  expect(draft.category).toBe("event_staff");
  expect(draft.slots).toBe(2);
});

test("an oboist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need an oboistx in Brooklyn, $50/hr").category).toBeUndefined();
});
