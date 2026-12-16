import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bassist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a bassist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bassists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a stated bassist count reads as gig slots", () => {
  expect(parseGigPosting("post a gig: need 2 bassists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two bassists in Brooklyn, $50/hr").slots).toBe(2);
});

test("asking for a bassist starts a gig, asking about one does not", () => {
  expect(isGigCommand("need a bassist in Brooklyn")).toBe(true);
  expect(isGigCommand("looking for 2 bassists in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need a bassist?")).toBe(false);
});

test("a refused bassist does not set the category or the slots", () => {
  const draft = parseGigPosting("post a gig: need 2 bartenders, not 3 bassists, in Brooklyn, $50/hr");
  expect(draft.category).toBe("event_staff");
  expect(draft.slots).toBe(2);
});

test("a bassist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a bassistx in Brooklyn, $50/hr").category).toBeUndefined();
});
