import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a per-shift/event/session gig rate conflicts instead of saving as fixed", () => {
  expect(parseGigPosting("need 1 tutor, $40 per session, remote").rateConflict).toBe(true);
  expect(parseGigPosting("need 2 bartenders, $150 per shift, remote").rateConflict).toBe(true);
  expect(parseGigPosting("need 1 dj, $300 per event, remote").rateConflict).toBe(true);
  expect(parseGigPosting("need 1 tutor, $40/session, remote").rateConflict).toBe(true);
  expect(parseGigPosting("need 1 cleaner, $80 a visit, remote").rateConflict).toBe(true);
});

test("stated hourly, daily, and fixed gig rates are unchanged", () => {
  expect(parseGigPosting("need 1 tutor, $40/hr, remote")).toMatchObject({ rateUnit: "hourly", rateMinCents: 4000 });
  expect(parseGigPosting("need 1 tutor, $40 per hour, remote")).toMatchObject({ rateUnit: "hourly", rateMinCents: 4000 });
  expect(parseGigPosting("need 1 dj, $300 flat for the event, remote")).toMatchObject({ rateUnit: "fixed", rateMinCents: 30000 });
  expect(parseGigPosting("need 2 bartenders, night shift, $150/day, remote")).toMatchObject({ rateUnit: "daily", rateMinCents: 15000 });
  expect(parseGigPosting("need 1 tutor, $200 total, remote")).toMatchObject({ rateUnit: "fixed", rateMinCents: 20000 });
});
