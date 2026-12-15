import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gig area refused after its name is not the gig area", () => {
  expect(parseGigPosting("posting a gig for a designer, $50/hr, remote, Brooklyn is not an option, Queens").area).toBe("queens");
  expect(parseGigPosting("posting a gig for a designer, $50/hr, remote, Brooklyn won't work, Queens").area).toBe("queens");
  expect(parseGigPosting("posting a gig for a designer, $50/hr, remote, Brooklyn is not possible, Queens").area).toBe("queens");
  expect(parseGigPosting("posting a gig for a designer, $50/hr, remote, Brooklyn is not an option").area).toBeUndefined();
});

test("a stated gig area is unchanged", () => {
  expect(parseGigPosting("posting a gig for a designer, $50/hr, remote, Brooklyn is an option").area).toBe("brooklyn");
  expect(parseGigPosting("posting a gig for a designer, $50/hr, remote, not Brooklyn, Queens").area).toBe("queens");
});
