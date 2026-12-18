import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a campursariist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a campursariist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a campursari singer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a campursari performer in Brooklyn, $50/hr").category).toBe("creative");
  const counted = parseGigPosting("post a gig: need 2 campursariists in Brooklyn, $50/hr");
  expect(counted.category).toBe("creative");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 campursari singers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a campursari lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a campursariistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need campursari in Brooklyn, $50/hr").category).toBeUndefined();
});
