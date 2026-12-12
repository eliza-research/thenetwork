import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";
import { parsePosting } from "../src/jobs.ts";

const base = "We're hiring a data analyst, $90k-$120k, ";

test("in-person and on-premise read as onsite like in person", () => {
  expect(parsePosting(base + "in-person in Brooklyn").mode).toBe("onsite");
  expect(parsePosting(base + "on-premise in Brooklyn").mode).toBe("onsite");
  expect(parsePosting(base + "in person in Brooklyn").mode).toBe("onsite");
  expect(parseGigPosting("post a gig: need a designer, in-person in Brooklyn, $50/hr").mode).toBe("onsite");
});

test("home-based and telework read as remote like work from home", () => {
  expect(parsePosting(base + "home-based").mode).toBe("remote");
  expect(parsePosting(base + "home based").mode).toBe("remote");
  expect(parsePosting(base + "telework").mode).toBe("remote");
  expect(parsePosting(base + "teleworking").mode).toBe("remote");
  expect(parseGigPosting("post a gig: need a designer, home-based, $50/hr").mode).toBe("remote");
  expect(parseGigPosting("post a gig: need a designer, telework, $50/hr").mode).toBe("remote");
});

test("refusals and existing modes are unchanged", () => {
  expect(parsePosting(base + "not in-person, remote").mode).toBe("remote");
  expect(parsePosting(base + "not home-based, onsite in Brooklyn").mode).toBe("onsite");
  expect(parsePosting(base + "home-based is not available").mode).toBe("onsite");
  expect(parsePosting(base + "in-person is not available").mode).toBeUndefined();
  expect(parsePosting(base + "remote").mode).toBe("remote");
  expect(parsePosting(base + "work from home").mode).toBe("remote");
});
