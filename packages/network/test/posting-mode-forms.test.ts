import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";
import { parsePosting } from "../src/jobs.ts";

// A post that says the work is done "remotely" or "on site" states the same
// work mode as "remote" or "on-site", which already parse; dropping the
// adverb and the spaced form leaves the mode unknown and asks for a
// neighborhood the post may already name.
test("remotely and on site read as the work mode they state", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, work remotely").mode).toBe("remote");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, on site in Brooklyn").mode).toBe("onsite");
  expect(parseGigPosting("post a gig: need a designer, work remotely, $50/hr").mode).toBe("remote");
  expect(parseGigPosting("post a gig: need a mover on site in Brooklyn $50/hr").mode).toBe("onsite");
});

test("existing work modes and refusals are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").mode).toBe("remote");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, on-site in Brooklyn").mode).toBe("onsite");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, not remotely, on site in Brooklyn").mode).toBe("onsite");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, hybrid in Brooklyn").mode).toBe("hybrid");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k").mode).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, not remotely").mode).toBe("onsite");
});
