import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gig slot count refused after it is named is not the slot count", () => {
  expect(parseGigPosting("Post a gig for a photographer, $30/hr, 2 slots is too many, 1 slot, remote").slots).toBe(1);
  expect(parseGigPosting("Post a gig for a photographer, $30/hr, 2 slots? No, 1 slot, remote").slots).toBe(1);
  expect(parseGigPosting("Post a gig for a photographer, $30/hr, 3 spots are too many, 2 spots, remote").slots).toBe(2);
});

test("an ordinary slot count is unchanged", () => {
  expect(parseGigPosting("Post a gig for a photographer, $30/hr, 2 slots, remote").slots).toBe(2);
  expect(parseGigPosting("Post a gig for a photographer, $30/hr, 2 slots, no experience needed, remote").slots).toBe(2);
});
