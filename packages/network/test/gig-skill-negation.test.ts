import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a negated gig skill is not saved as a wanted skill", () => {
  expect(parseGigPosting("need a mover in Brooklyn, no bartending, $50/hr").skills ?? []).toEqual([]);
  expect(parseGigPosting("need a photographer in Brooklyn, no video, $50/hr").skills).toEqual(["photography"]);
  expect(parseGigPosting("need a mover in Brooklyn, bartending not needed, $50/hr").skills ?? []).toEqual([]);
  expect(parseGigPosting("need a photographer in Brooklyn, no need for video, $50/hr").skills).toEqual(["photography"]);
  expect(parseGigPosting("need a photographer in Brooklyn, doesn't need video, $50/hr").skills).toEqual(["photography"]);
  expect(parseGigPosting("need a photographer in Brooklyn, don’t need video, $50/hr").skills).toEqual(["photography"]);
});

test("a stated gig skill is unchanged", () => {
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr").skills).toEqual(["bartending"]);
  expect(parseGigPosting("need a mover in Brooklyn with bartending experience, $50/hr").skills).toEqual(["bartending"]);
});

test("a refused gig skill list saves none of its skills", () => {
  expect(parseGigPosting("need a mover in Brooklyn, no bartending or tutoring, $50/hr").skills ?? []).toEqual([]);
  expect(parseGigPosting("need a photographer in Brooklyn, no video or design, $50/hr").skills).toEqual(["photography"]);
  expect(parseGigPosting("need a mover in Brooklyn, no bartending or tutoring or design, $50/hr").skills ?? []).toEqual([]);
  expect(parseGigPosting("need a mover in Brooklyn, bartending or tutoring not needed, $50/hr").skills ?? []).toEqual([]);
  expect(parseGigPosting("need a mover in Brooklyn, bartending, tutoring not needed, $50/hr").skills ?? []).toEqual([]);
});

test("a stated gig skill after a refused one is unchanged", () => {
  expect(parseGigPosting("need a mover in Brooklyn, no bartending, tutoring wanted, $50/hr").skills).toEqual(["tutoring"]);
  expect(parseGigPosting("need a mover in Brooklyn with bartending and tutoring experience, $50/hr").skills).toEqual(["bartending", "tutoring"]);
});
