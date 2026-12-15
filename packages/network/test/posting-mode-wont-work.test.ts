import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";
import { parsePosting } from "../src/jobs.ts";

test("a work mode that won't work is not the posting or gig mode", () => {
  expect(parsePosting("We're hiring a designer, $120k-$140k, remote won't work, hybrid in Brooklyn").mode).toBe("hybrid");
  expect(parsePosting("We're hiring a designer, $120k-$140k, remote work won't work, hybrid in Brooklyn").mode).toBe("hybrid");
  expect(parsePosting("We're hiring a designer, $120k-$140k, hybrid will not work, in-office in Brooklyn").mode).toBe("onsite");
  expect(parseGigPosting("Need a mover, $50/hr, remote won't work, hybrid in Brooklyn").mode).toBe("hybrid");
});

test("a stated work mode is unchanged", () => {
  expect(parsePosting("We're hiring a designer, $120k-$140k, remote works, hybrid in Brooklyn").mode).toBe("remote");
  expect(parsePosting("We're hiring a designer, $120k-$140k, remote, in Brooklyn").mode).toBe("remote");
  expect(parsePosting("We're hiring a designer, $120k-$140k, not remote, hybrid in Brooklyn").mode).toBe("hybrid");
});
