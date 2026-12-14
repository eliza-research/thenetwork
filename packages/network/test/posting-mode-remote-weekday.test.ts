import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";
import { parsePosting } from "../src/jobs.ts";

test("a remote weekday does not override the stated hybrid or onsite mode", () => {
  expect(parsePosting("We're hiring a data analyst, hybrid in Brooklyn, remote on Fridays, $90k-$120k").mode).toBe("hybrid");
  expect(parsePosting("We're hiring a data analyst, onsite in Brooklyn, remote Fridays, $90k-$120k").mode).toBe("onsite");
  expect(parsePosting("We're hiring a data analyst, hybrid in Brooklyn, WFH on Mondays, $90k-$120k").mode).toBe("hybrid");
  expect(parseGigPosting("need a tutor in Brooklyn, onsite, remote Fridays, $60/hr").mode).toBe("onsite");
});

test("a plain remote statement still reads as remote", () => {
  expect(parsePosting("We're hiring a data analyst, remote, $90k-$120k").mode).toBe("remote");
  expect(parsePosting("We're hiring a data analyst, remote on Fridays, $90k-$120k").mode).toBe("remote");
  expect(parsePosting("We're hiring a data analyst, hybrid or remote, $90k-$120k").mode).toBe("remote");
  expect(parsePosting("We're hiring a data analyst, hybrid in Brooklyn, $90k-$120k").mode).toBe("hybrid");
});

test("a split remote/onsite week reads as hybrid", () => {
  expect(parsePosting("We're hiring a data analyst, 2 days remote, 3 days onsite, $90k-$120k, Brooklyn").mode).toBe("hybrid");
  expect(parsePosting("We're hiring a data analyst, remote 2 days a week, onsite 3 days a week, $90k-$120k, Brooklyn").mode).toBe("hybrid");
  expect(parsePosting("We're hiring a data analyst, 3 days in office, 2 days WFH, $90k-$120k, Brooklyn").mode).toBe("hybrid");
});

test("a subordinate remote team/meetings mention does not override hybrid or onsite", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, remote team").mode).toBe("hybrid");
  expect(parsePosting("hiring a data analyst, $90k-$120k, onsite in Brooklyn, remote meetings").mode).toBe("onsite");
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, remote-first company").mode).toBe("hybrid");
  expect(parseGigPosting("need a tutor in Brooklyn, $50/hr, onsite, remote lessons available").mode).toBe("onsite");
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote team").mode).toBe("remote");
});

test("remote clients do not override a stated hybrid or onsite mode", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, remote clients").mode).toBe("hybrid");
  expect(parsePosting("hiring a data analyst, $90k-$120k, onsite in Brooklyn, remote customers").mode).toBe("onsite");
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, Brooklyn clients").mode).toBe("remote");
});

test("an every-weekday or short day name does not override the stated hybrid mode", () => {
  expect(parsePosting("We're hiring a data analyst, hybrid in Brooklyn, remote every Friday, $90k-$120k").mode).toBe("hybrid");
  expect(parsePosting("We're hiring a data analyst, hybrid in Brooklyn, remote on Fri, $90k-$120k").mode).toBe("hybrid");
  expect(parsePosting("We're hiring a data analyst, onsite in Brooklyn, remote each Mon, $90k-$120k").mode).toBe("onsite");
});
