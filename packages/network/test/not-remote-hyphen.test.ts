import { describe, expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";
import { parsePosting } from "../src/jobs.ts";

describe("refused remote spellings", () => {
  test("hyphenated and joined refusals read as not remote", () => {
    expect(parsePosting("We're hiring a data analyst, $90k-$120k, not-remote, in Brooklyn").mode).toBe("onsite");
    expect(parsePosting("We're hiring a data analyst, $90k-$120k, nonremote, in Brooklyn").mode).toBe("onsite");
    expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, not-remote").mode).toBe("onsite");
    expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, nonremote").mode).toBe("onsite");
  });

  test("offered modes keep their reading", () => {
    expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, in Brooklyn").mode).toBe("remote");
    expect(parsePosting("We're hiring a data analyst, $90k-$120k, hybrid, in Brooklyn").mode).toBe("hybrid");
    expect(parsePosting("We're hiring a data analyst, $90k-$120k, not remote, in Brooklyn").mode).toBe("onsite");
    expect(parsePosting("We're hiring a data analyst, $90k-$120k, non-remote, in Brooklyn").mode).toBe("onsite");
  });
});
