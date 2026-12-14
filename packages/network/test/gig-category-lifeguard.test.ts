import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a lifeguard gig reads as event_staff like a bartender or server gig", () => {
  expect(parseGigPosting("post a gig: need a lifeguard in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 lifeguards in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a life guard in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a life-guard in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a bare guard or life does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a guard in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a life in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a lifeguardx in Brooklyn, $50/hr").category).toBeUndefined();
});
