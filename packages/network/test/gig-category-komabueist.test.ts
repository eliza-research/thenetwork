import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a komabueist gig reads as creative like a musician or florist gig", () => {
  expect(parseGigPosting("post a gig: need a komabueist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a komabue player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted komabueists read as slots and start a gig like counted florists", () => {
  expect(isGigCommand("need two komabueists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 komabue players in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two komabueists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("need two komabue players in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(isGigCommand("Do you need two komabueists?")).toBe(false);
});

test("a refused komabueist count does not set slots or category", () => {
  expect(parseGigPosting("not two komabueists, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three komabueists").slots).toBeUndefined();
});

test("a bare komabue or a komabueist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a komabue in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a komabueistx in Brooklyn, $50/hr").category).toBeUndefined();
});
