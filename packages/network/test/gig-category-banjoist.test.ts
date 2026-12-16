import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a banjoist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a banjoist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 banjoists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a stated banjoist count reads as gig slots", () => {
  expect(parseGigPosting("post a gig: need 2 banjoists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two banjoists in Brooklyn, $50/hr").slots).toBe(2);
});

test("asking for a banjoist starts a gig, asking about one does not", () => {
  expect(isGigCommand("need a banjoist in Brooklyn")).toBe(true);
  expect(isGigCommand("looking for 2 banjoists in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need a banjoist?")).toBe(false);
});

test("a refused banjoist does not set the category or the slots", () => {
  const draft = parseGigPosting("post a gig: need 2 bartenders, not 3 banjoists, in Brooklyn, $50/hr");
  expect(draft.category).toBe("event_staff");
  expect(draft.slots).toBe(2);
});

test("a banjoist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a banjoistx in Brooklyn, $50/hr").category).toBeUndefined();
});
