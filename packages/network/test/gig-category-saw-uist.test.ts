import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a saw-uist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a saw-uist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a saw u player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted saw-uists supply category and slots and can start a gig", () => {
  expect(parseGigPosting("post a gig: need 2 saw-uists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two saw u players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("need 2 saw-uists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two saw-uists in Brooklyn, $50/hr")).toBe(true);
});

test("a refused or audience saw-uist does not supply category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a saw-uist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no saw-uists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two saw-uists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("need a tutor for three saw-uists")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("need a tutor for three saw-uists").slots).toBeUndefined();
});

test("the bare instrument or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a saw u in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a saw-uistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a saw in Brooklyn, $50/hr").category).toBeUndefined();
});
