import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";
import { parsePosting } from "../src/jobs.ts";

test("a remote interview or planning call is not the work mode", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, remote interview, must have SQL").mode).toBe("hybrid");
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, interview remote, must have SQL").mode).toBe("hybrid");
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr, event Saturday, remote planning call Friday").mode).toBeUndefined();
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr, event Saturday, planning call remote").mode).toBeUndefined();
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr, event Saturday, remote interview").mode).toBeUndefined();
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, interview will be remote, must have SQL").mode).toBe("hybrid");
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, remote video interview, must have SQL").mode).toBe("hybrid");
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, remote onboarding, must have SQL").mode).toBe("hybrid");
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, onboarding remote, must have SQL").mode).toBe("hybrid");
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, remote phone screen, must have SQL").mode).toBe("hybrid");
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, remote assessment, must have SQL").mode).toBe("hybrid");
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, assessment remote, must have SQL").mode).toBe("hybrid");
});

test("a remote role title keeps its mode", () => {
  expect(parsePosting("hiring a remote onboarding specialist, $70k").mode).toBe("remote");
  expect(parsePosting("hiring a remote assessment coordinator, $70k").mode).toBe("remote");
});

test("a stated remote mode is unchanged", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, must have SQL").mode).toBe("remote");
  expect(parseGigPosting("need a remote tutor in Brooklyn, $50/hr, Saturday").mode).toBe("remote");
});
