import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a gaidist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a gaidist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a gaidistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("counted gaidists read as slots and start a gig", () => {
  expect(isGigCommand("need two gaidists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two gaidists?")).toBe(false);
  expect(parseGigPosting("need two gaidists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("post a gig: need 2 gaidists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("a refused or audience gaidist count is not the worker count", () => {
  expect(parseGigPosting("not two gaidists, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three gaidists").slots).toBeUndefined();
});
