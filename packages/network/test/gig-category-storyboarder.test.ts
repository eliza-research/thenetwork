import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a storyboarder gig reads as creative like an illustrator gig", () => {
  expect(parseGigPosting("post a gig: need a storyboarder in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a storyboard artist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need storyboarding help in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an illustrator in Brooklyn, $50/hr").category).toBe("creative");
});

test("storyboarders are counted like other gig roles", () => {
  expect(parseGigPosting("post a gig: need 2 storyboarders in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two storyboard artists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("gig: 3 storyboarders, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 3 });
});

test("a refused storyboarder never supplies the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a storyboarder")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two storyboarders, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no storyboarders needed").category).toBeUndefined();
});

test("storyboarder requests start a gig, questions and refusals do not", () => {
  expect(isGigCommand("need a storyboarder in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a storyboard artist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 storyboard artists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a storyboarder?")).toBe(false);
  expect(isGigCommand("We don't need a storyboarder in Brooklyn, $50/hr")).toBe(false);
});

test("a storyboarder offering work reads as a creative gig offer", () => {
  expect(parseNaturalGigIntent("I'm a storyboarder offering storyboards for short films"))
    .toMatchObject({ side: "offering", category: "creative" });
  expect(parseNaturalGigIntent("I'm a storyboard artist available for freelance work"))
    .toMatchObject({ side: "offering", category: "creative" });
});
