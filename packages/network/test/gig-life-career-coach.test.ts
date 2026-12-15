import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a singular life or career coach reaches gig intake like a tutor", () => {
  expect(isGigCommand("need a life coach in Brooklyn, $80/hr")).toBe(true);
  expect(parseGigPosting("need a life coach in Brooklyn, $80/hr")).toMatchObject({
    title: "life coach", category: "tutoring", area: "brooklyn",
  });
  expect(isGigCommand("need a career coach, remote, $80/hr")).toBe(true);
  expect(parseGigPosting("need a career coach, remote, $80/hr")).toMatchObject({
    title: "career coach", category: "tutoring", mode: "remote",
  });
  expect(isGigCommand("Do you need a life coach?")).toBe(false);
  expect(isGigCommand("need a life coach?")).toBe(false);
});

test("counted life and career coaches read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 life coaches in Brooklyn, $80/hr")).toBe(true);
  expect(parseGigPosting("need 2 life coaches in Brooklyn, $80/hr")).toMatchObject({
    slots: 2, title: "life coaches", category: "tutoring",
  });
  expect(isGigCommand("need two career coaches, remote, $80/hr")).toBe(true);
  expect(parseGigPosting("need two career coaches, remote, $80/hr")).toMatchObject({
    slots: 2, title: "career coaches", category: "tutoring", mode: "remote",
  });
  expect(parseGigPosting("post a gig: need 3 life coaches in Brooklyn, $80/hr").slots).toBe(3);
  expect(parseGigPosting("post a gig: no life coaches, need 2 tutors in Brooklyn, $40/hr").slots).toBe(2);
});

test("a life or career coach offering sessions reads as a gig offerer", () => {
  expect(parseNaturalGigIntent("I'm a life coach offering sessions in Brooklyn, $80/hr")).toMatchObject({
    side: "offering", category: "tutoring", area: "brooklyn",
  });
  expect(parseNaturalGigIntent("I'm a career coach offering sessions, remote, $80/hr")).toMatchObject({
    side: "offering", category: "tutoring", mode: "remote",
  });
  expect(parseNaturalGigIntent("offering life coaching in Brooklyn, $80/hr")).toMatchObject({
    side: "offering", category: "tutoring",
  });
  expect(parseNaturalGigIntent("available for career coaching, remote, $80/hr")).toMatchObject({
    side: "offering", category: "tutoring",
  });
});
