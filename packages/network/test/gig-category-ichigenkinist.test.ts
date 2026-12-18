import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an ichigenkinist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need an ichigenkinist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", title: "ichigenkinist",
  });
  expect(parseGigPosting("post a gig: need an ichigenkin player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a singular ichigenkinist request starts a gig like the counted form", () => {
  expect(isGigCommand("need an ichigenkinist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a freelance ichigenkinist, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 ichigenkinists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need two ichigenkinists in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
  expect(parseGigPosting("post a gig: need 2 ichigenkin players in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
});

test("a refused ichigenkinist does not set the category, and lookalikes do not match", () => {
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, not an ichigenkinist").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an ichigenkinistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an ichigenkin in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("Do you need an ichigenkinist?")).toBe(false);
});
