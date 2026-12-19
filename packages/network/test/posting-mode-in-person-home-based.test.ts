import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";
import { parsePosting } from "../src/jobs.ts";

const base = "We're hiring a data analyst, $90k-$120k, ";

test("on-premise reads as onsite like on-premises", () => {
  expect(parsePosting(base + "on-premise in Brooklyn").mode).toBe("onsite");
  expect(parseGigPosting("post a gig: need a designer, on-premise in Brooklyn, $50/hr").mode).toBe("onsite");
});

test("home-based and telework read as remote like work from home", () => {
  expect(parsePosting(base + "home-based").mode).toBe("remote");
  expect(parsePosting(base + "home based").mode).toBe("remote");
  expect(parsePosting(base + "telework").mode).toBe("remote");
  expect(parsePosting(base + "teleworking").mode).toBe("remote");
  expect(parseGigPosting("post a gig: need a designer, home-based, $50/hr").mode).toBe("remote");
  expect(parseGigPosting("post a gig: need a designer, telework, $50/hr").mode).toBe("remote");
});

test("a role described as home-based keeps its title and is not read as remote", () => {
  const posting = parsePosting("We're hiring a home-based care aide, $20/hr in Queens");
  expect(posting.title).toBe("home-based care aide");
  expect(posting.mode).not.toBe("remote");
  const gig = parseGigPosting("post a gig: need a home-based care aide in Queens, $20/hr");
  expect(gig.title).toBe("home-based care aide");
  expect(gig.mode).not.toBe("remote");
});

test("refusals of the new modes are unchanged", () => {
  expect(parsePosting(base + "not home-based, onsite in Brooklyn").mode).toBe("onsite");
  expect(parsePosting(base + "home-based is not available").mode).toBe("onsite");
});
