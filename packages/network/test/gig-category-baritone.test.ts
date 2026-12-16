import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a baritone gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a baritone in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 baritones in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a stated baritone count reads as gig slots", () => {
  expect(parseGigPosting("post a gig: need 2 baritones in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two baritones in Brooklyn, $50/hr").slots).toBe(2);
});

test("asking for a baritone starts a gig, asking about one does not", () => {
  expect(isGigCommand("need a baritone in Brooklyn")).toBe(true);
  expect(isGigCommand("looking for 2 baritones in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need a baritone?")).toBe(false);
});

test("a refused baritone does not set the category or the slots", () => {
  const draft = parseGigPosting("post a gig: need 2 bartenders, not 3 baritones, in Brooklyn, $50/hr");
  expect(draft.category).toBe("event_staff");
  expect(draft.slots).toBe(2);
});

test("a baritone lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a baritonex in Brooklyn, $50/hr").category).toBeUndefined();
});
