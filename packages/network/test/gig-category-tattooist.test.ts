import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tattooist gig reads as creative like an illustrator or mural gig", () => {
  expect(parseGigPosting("post a gig: need a tattooist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tattooists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an illustrator in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("tattooists are counted and can start a gig command", () => {
  expect(parseGigPosting("post a gig: need 2 tattooists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two tattooists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("need a tattooist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 tattooists in Brooklyn, $50/hr")).toBe(true);
});

test("a refused tattooist or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a tattooist").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: no tattooists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tattooistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("Need a tattooist?")).toBe(false);
  expect(isGigCommand("We don't need a tattooist in Brooklyn, $50/hr")).toBe(false);
});
