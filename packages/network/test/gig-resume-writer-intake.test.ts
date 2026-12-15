import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a resume writer request reaches gig intake like other singular roles", () => {
  expect(isGigCommand("need a resume writer, $200 fixed, remote")).toBe(true);
  expect(isGigCommand("looking for a freelance resume writer, $200 fixed, remote")).toBe(true);
  expect(isGigCommand("Do you need a resume writer?")).toBe(false);
  expect(parseGigPosting("need a resume writer, $200 fixed, remote")).toMatchObject({
    title: "resume writer", category: "writing_ops", rateUnit: "fixed", rateMinCents: 20000, mode: "remote",
  });
});

test("a stated resume writer count reads as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 resume writers, $200 fixed, remote")).toBe(true);
  expect(isGigCommand("need two resume writers, $200 fixed, remote")).toBe(true);
  expect(parseGigPosting("need 2 resume writers, $200 fixed, remote")).toMatchObject({
    title: "resume writers", category: "writing_ops", slots: 2,
  });
  expect(parseGigPosting("need two resume writers, $200 fixed, remote").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr, not 2 resume writers").slots).toBeUndefined();
});
