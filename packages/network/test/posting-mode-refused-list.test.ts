import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";
import { parsePosting } from "../src/jobs.ts";

test("a refused work-mode list saves none of its modes", () => {
  expect(parseGigPosting("need a mover, $50/hr, remote and hybrid are not available, onsite in Brooklyn").mode).toBe("onsite");
  expect(parseGigPosting("need a mover, $50/hr, remote and hybrid aren't available, onsite in Brooklyn").mode).toBe("onsite");
  expect(parseGigPosting("need a mover, $50/hr, remote, hybrid, and onsite are not available, in Brooklyn").mode).toBeUndefined();
  expect(parsePosting("Hiring a designer, $120k-$140k, remote and hybrid are not available, onsite in Brooklyn").mode).toBe("onsite");
});

test("stated and singly refused modes are unchanged", () => {
  expect(parseGigPosting("need a mover, $50/hr, remote or hybrid is not available, onsite in Brooklyn").mode).toBe("onsite");
  expect(parseGigPosting("need a mover, $50/hr, remote is not available, hybrid in Brooklyn").mode).toBe("hybrid");
  expect(parseGigPosting("need a mover, $50/hr, remote and hybrid are available").mode).toBe("remote");
  expect(parseGigPosting("need a mover, $50/hr, remote, hybrid in Brooklyn").mode).toBe("remote");
  expect(parseGigPosting("need a mover, $50/hr, not remote, hybrid in Brooklyn").mode).toBe("hybrid");
});
