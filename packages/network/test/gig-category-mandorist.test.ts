import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a mandorist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a mandorist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 mandorists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted mandorists read as slots and start a gig, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 mandorists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two mandorists in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need a mandorist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 mandorists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a mandorist?")).toBe(false);
});

test("a refused mandorist count does not set slots or category", () => {
  const draft = parseGigPosting("post a gig: need 2 photographers, not 3 mandorists, in Brooklyn, $50/hr");
  expect(draft.slots).toBe(2);
  expect(draft.category).toBe("photography");
});

test("the instrument alone or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a mandora in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mandoristx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 mandoristxs in Brooklyn, $50/hr").slots).toBeUndefined();
});
