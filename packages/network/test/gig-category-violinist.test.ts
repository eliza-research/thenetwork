import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a violinist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a violinist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 violinists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a stated violinist count reads as gig slots", () => {
  expect(parseGigPosting("post a gig: need 2 violinists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two violinists in Brooklyn, $50/hr").slots).toBe(2);
});

test("asking for a violinist starts a gig, asking about one does not", () => {
  expect(isGigCommand("need a violinist in Brooklyn")).toBe(true);
  expect(isGigCommand("looking for 2 violinists in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need a violinist?")).toBe(false);
});

test("a refused violinist does not set the category or the slots", () => {
  const draft = parseGigPosting("post a gig: need 2 bartenders, not 3 violinists, in Brooklyn, $50/hr");
  expect(draft.category).toBe("event_staff");
  expect(draft.slots).toBe(2);
});

test("a violinist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a violinistx in Brooklyn, $50/hr").category).toBeUndefined();
});
