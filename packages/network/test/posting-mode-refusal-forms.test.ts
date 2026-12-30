import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";
import { parsePosting } from "../src/jobs.ts";

test("a work mode refused as a role or an unoffered arrangement is not read as that mode", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, this is not a remote role, in Brooklyn").mode).toBe("onsite");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, we don't offer remote work, in Brooklyn").mode).toBe("onsite");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, not a hybrid position, in Brooklyn").mode).toBeUndefined();
  expect(parseGigPosting("Need a designer, $50/hr, not a remote gig, in Brooklyn").mode).toBe("onsite");
  expect(parseGigPosting("Need a designer, $50/hr, we don't offer remote work, in Brooklyn").mode).toBe("onsite");
});

test("a stated or offered work mode is unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, in Brooklyn").mode).toBe("remote");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, we offer remote work").mode).toBe("remote");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, a remote role").mode).toBe("remote");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, not a remote-first company, remote").mode).toBe("remote");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, hybrid in Brooklyn, not a remote role").mode).toBe("hybrid");
});
