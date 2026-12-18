import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a taishogotoist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a taishogotoist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a taishogotoistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("counted taishogotoists start a gig and read as slots", () => {
  expect(isGigCommand("need two taishogotoists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two taishogotoists?")).toBe(false);
  expect(parseGigPosting("need two taishogotoists in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
});

test("a refused or audience taishogotoist count does not set the worker count", () => {
  expect(parseGigPosting("not two taishogotoists, need three tutors")).toMatchObject({
    slots: 3, category: "tutoring",
  });
  expect(parseGigPosting("need a tutor to help three taishogotoists").slots).toBeUndefined();
});
