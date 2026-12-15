import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a qualified developer gig starts intake like a plain developer gig", () => {
  expect(isGigCommand("need a web developer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a full-stack developer, remote, $60/hr")).toBe(true);
  expect(isGigCommand("need a mobile developer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need an iOS developer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a freelance front-end developer, remote, $60/hr")).toBe(true);
  expect(isGigCommand("need a developer in Brooklyn, $50/hr")).toBe(true);
});

test("a qualified developer gig reads as dev_design with its slot count", () => {
  expect(parseGigPosting("post a gig: need a web developer in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need 2 web developers in Brooklyn, $50/hr"))
    .toMatchObject({ category: "dev_design", slots: 2 });
  expect(parseGigPosting("post a gig: need two full-stack developers, remote, $60/hr"))
    .toMatchObject({ category: "dev_design", slots: 2 });
  expect(parseGigPosting("post a gig: need 3 android developers in Brooklyn, $50/hr"))
    .toMatchObject({ category: "dev_design", slots: 3 });
});

test("a qualified developer offering services is a natural gig offerer", () => {
  expect(parseNaturalGigIntent("I'm a web developer offering landing pages, $500 fixed"))
    .toMatchObject({ side: "offering", category: "dev_design" });
  expect(parseNaturalGigIntent("I'm a full-stack developer offering web apps, $500 fixed"))
    .toMatchObject({ side: "offering", category: "dev_design" });
});

test("qualified developer guards and other roles are unchanged", () => {
  expect(isGigCommand("Need a web developer?")).toBe(false);
  expect(isGigCommand("We don't need a web developer in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 tutors, not 3 web developers"))
    .toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a designer in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
