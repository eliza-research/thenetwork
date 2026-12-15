import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a typesetter gig reads as writing_ops like proofreader/editor", () => {
  expect(parseGigPosting("post a gig: need a typesetter for my book, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need typesetting for a report, $50/hr").category).toBe("writing_ops");
});

test("counted typesetters read as slots and start a gig, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 typesetters, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two typesetters, $50/hr").slots).toBe(2);
  expect(isGigCommand("need a typesetter, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 typesetters, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a typesetter?")).toBe(false);
});

test("a typesetter offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a typesetter offering book layout")?.side).toBe("offering");
  expect(parseNaturalGigIntent("I'm a typesetter offering book layout")?.category).toBe("writing_ops");
});
