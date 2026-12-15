import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";
import { parsePosting } from "../src/jobs.ts";

test("a mode refused as unavailable working or a work arrangement is not read as that mode", () => {
  for (const phrase of [
    "remote working unavailable",
    "remote working is not available",
    "remote work arrangement unavailable",
    "remote work arrangement is not available",
    "remote work arrangements unavailable",
    "remote work arrangements are not available",
    "remote working arrangements unavailable",
    "remote working arrangements are not available",
  ]) {
    expect(parsePosting("Hiring a data analyst, $90k-$120k, " + phrase + ", in Brooklyn").mode, phrase).toBe("onsite");
    expect(parseGigPosting("Need a designer, $50/hr, " + phrase + ", in Brooklyn").mode, phrase).toBe("onsite");
  }
  expect(parsePosting("Hiring a data analyst, $90k-$120k, hybrid working unavailable, in Brooklyn").mode).toBeUndefined();
  expect(parseGigPosting("Need a designer, $50/hr, hybrid work arrangement is not available, in Brooklyn").mode).toBeUndefined();
});

test("available working and work arrangements still read as their mode", () => {
  expect(parsePosting("Hiring a data analyst, $90k-$120k, remote working available").mode).toBe("remote");
  expect(parseGigPosting("Need a designer, $50/hr, remote work arrangement available").mode).toBe("remote");
  expect(parsePosting("Hiring a data analyst, $90k-$120k, hybrid working in Brooklyn").mode).toBe("hybrid");
});
