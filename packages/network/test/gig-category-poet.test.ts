import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a poet gig reads as writing_ops like a writer gig", () => {
  expect(parseGigPosting("post a gig: need a poet in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a poetry reading in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a poet request starts gig intake like a writer request", () => {
  expect(isGigCommand("need a poet in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a poet in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a poet?")).toBe(false);
  expect(parseGigPosting("need a poet in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("a stated poet count reads as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 poets in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 poets in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
  expect(parseGigPosting("post a gig: need two poets in Brooklyn, $50/hr").slots).toBe(2);
});

test("a refused poet count does not become the slot count", () => {
  expect(parseGigPosting("post a gig: need 2 writers, not 3 poets, in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
  expect(parseGigPosting("post a gig: need 2 poets, no writers, in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
});
