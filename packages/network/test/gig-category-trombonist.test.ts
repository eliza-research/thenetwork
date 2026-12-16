import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a trombonist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a trombonist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 trombonists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a stated trombonist count reads as gig slots", () => {
  expect(parseGigPosting("post a gig: need 2 trombonists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two trombonists in Brooklyn, $50/hr").slots).toBe(2);
});

test("asking for a trombonist starts a gig, asking about one does not", () => {
  expect(isGigCommand("need a trombonist in Brooklyn")).toBe(true);
  expect(isGigCommand("looking for 2 trombonists in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need a trombonist?")).toBe(false);
});

test("a refused trombonist does not set the category or the slots", () => {
  const draft = parseGigPosting("post a gig: need 2 bartenders, not 3 trombonists, in Brooklyn, $50/hr");
  expect(draft.category).toBe("event_staff");
  expect(draft.slots).toBe(2);
});

test("a trombonist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a trombonistx in Brooklyn, $50/hr").category).toBeUndefined();
});
