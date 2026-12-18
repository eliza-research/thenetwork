import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a narukoist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a narukoist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a narukoistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("counted narukoists start a gig and read as slots", () => {
  expect(isGigCommand("need two narukoists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two narukoists?")).toBe(false);
  expect(parseGigPosting("need two narukoists in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
});

test("a refused or audience narukoist count does not set the worker count", () => {
  expect(parseGigPosting("not two narukoists, need three tutors")).toMatchObject({
    slots: 3, category: "tutoring",
  });
  expect(parseGigPosting("need a tutor to help three narukoists").slots).toBeUndefined();
});
