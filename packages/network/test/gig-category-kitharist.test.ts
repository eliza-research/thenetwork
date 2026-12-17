import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a kitharist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a kitharist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 kitharists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a stated kitharist count reaches the gig slots", () => {
  expect(parseGigPosting("post a gig: need 2 kitharists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two kitharists in Brooklyn, $50/hr").slots).toBe(2);
});

test("asking for a kitharist starts a gig, a question does not", () => {
  expect(isGigCommand("need a kitharist in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 kitharists in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need a kitharist?")).toBe(false);
});

test("a refused kitharist does not override the requested role", () => {
  const draft = parseGigPosting("post a gig: need 2 painters in Brooklyn, $50/hr, not kitharists");
  expect(draft.category).toBe("labor_moving");
  expect(draft.slots).toBe(2);
});
