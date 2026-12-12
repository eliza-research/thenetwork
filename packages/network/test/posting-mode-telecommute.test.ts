import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";
import { parsePosting } from "../src/jobs.ts";

test("telecommute and work from anywhere read as remote", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, telecommute").mode).toBe("remote");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, telecommuting").mode).toBe("remote");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, work from anywhere").mode).toBe("remote");
  expect(parseGigPosting("post a gig: need a designer, telecommute, $50/hr").mode).toBe("remote");
  expect(parseGigPosting("post a gig: need a designer, work from anywhere, $50/hr").mode).toBe("remote");
});

test("office-based and on premises read as onsite", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, office-based in Brooklyn").mode).toBe("onsite");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, on premises in Brooklyn").mode).toBe("onsite");
  expect(parseGigPosting("post a gig: need a designer, office-based in Brooklyn, $50/hr").mode).toBe("onsite");
  expect(parseGigPosting("post a gig: need a designer, on premises in Brooklyn, $50/hr").mode).toBe("onsite");
});

test("refusals and existing modes are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, not telecommute, office-based in Brooklyn").mode).toBe("onsite");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, not office-based, telecommute").mode).toBe("remote");
  expect(parseGigPosting("post a gig: need a designer, not telecommute, office-based in Brooklyn, $50/hr").mode).toBe("onsite");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").mode).toBe("remote");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, in-office in Brooklyn").mode).toBe("onsite");
  expect(parsePosting("We're hiring a data analyst telecommute, $90k-$120k")).toMatchObject({ title: "data analyst", mode: "remote" });
});
