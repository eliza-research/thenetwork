import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";
import { parsePosting } from "../src/jobs.ts";

test("hiring 2x a role reads as two openings with the role as title", () => {
  const post = parsePosting("We're hiring 2x data analysts, $90k-$120k, remote");
  expect(post.openings).toBe(2);
  expect(post.title).toBe("data analysts");
  expect(parsePosting("We're hiring 2 x data analysts, $90k-$120k, remote").openings).toBe(2);
  expect(parsePosting("We're hiring 3x engineers, $90k-$120k, remote").openings).toBe(3);
});

test("a gig for 2x a role reads as two slots with the role as title", () => {
  const gig = parseGigPosting("post a gig: need 2x movers in Brooklyn, $50/hr");
  expect(gig.slots).toBe(2);
  expect(gig.title).toBe("movers");
  expect(parseGigPosting("post a gig: need 2 x movers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: 2x spots in Brooklyn, $50/hr").slots).toBe(2);
});

test("existing count readings are unchanged", () => {
  expect(parsePosting("We're hiring 2 data analysts, $90k-$120k, remote").openings).toBe(2);
  expect(parsePosting("We're hiring data analysts x2, $90k-$120k, remote").openings).toBe(2);
  expect(parseGigPosting("post a gig: need 2 movers in Brooklyn, $50/hr").slots).toBe(2);
});
