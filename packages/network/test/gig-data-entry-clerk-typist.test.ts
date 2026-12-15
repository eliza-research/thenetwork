import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("data entry, clerk, and typist gigs start intake like assistant gigs", () => {
  expect(isGigCommand("I need a data entry clerk, $25/hr remote")).toBe(true);
  expect(isGigCommand("I need a data entry specialist, $25/hr remote")).toBe(true);
  expect(isGigCommand("I need a typist, $25/hr remote")).toBe(true);
  expect(isGigCommand("I need a clerk, $25/hr remote")).toBe(true);
  expect(parseGigPosting("I need a data entry clerk, $25/hr remote")).toMatchObject({
    title: "data entry clerk", category: "writing_ops",
  });
  expect(parseGigPosting("I need a typist, $25/hr remote").category).toBe("writing_ops");
  expect(parseGigPosting("I need a clerk, $25/hr remote").category).toBe("writing_ops");
});

test("counted data entry, clerk, and typist gigs keep their slots and category", () => {
  expect(isGigCommand("need 2 data entry clerks, $25/hr remote")).toBe(true);
  expect(parseGigPosting("need 2 data entry clerks, $25/hr remote")).toMatchObject({
    slots: 2, category: "writing_ops",
  });
  expect(isGigCommand("need two typists, $25/hr remote")).toBe(true);
  expect(parseGigPosting("need two typists, $25/hr remote")).toMatchObject({
    slots: 2, category: "writing_ops",
  });
  expect(parseGigPosting("need 2 clerks, $25/hr remote")).toMatchObject({
    slots: 2, category: "writing_ops",
  });
});

test("questions and unrelated roles keep their routing", () => {
  expect(isGigCommand("Do you need a typist?")).toBe(false);
  expect(isGigCommand("Do you need two typists?")).toBe(false);
  expect(isGigCommand("I need an assistant, $25/hr remote")).toBe(true);
  expect(parseGigPosting("need 2 editors, $25/hr remote").slots).toBe(2);
  expect(isGigCommand("need a server for my website")).toBe(false);
  expect(parseGigPosting("post a gig: need a bookseller, $50/hr").category).toBeUndefined();
});
