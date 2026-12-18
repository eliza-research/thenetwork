import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a sasandoist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a sasandoist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 sasandoists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a sasandoist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a sasandoistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a sasando in Brooklyn, $50/hr").category).toBeUndefined();
});
