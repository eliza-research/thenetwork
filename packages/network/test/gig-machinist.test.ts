import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a machinist gig reads like other counted trade gigs", () => {
  expect(isGigCommand("need a machinist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 machinists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two machinists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a machinist in Brooklyn, $50/hr"))
    .toMatchObject({ category: "labor_moving", skills: ["machining"] });
  expect(parseGigPosting("post a gig: need 2 machinists in Brooklyn, $50/hr"))
    .toMatchObject({ category: "labor_moving", slots: 2, skills: ["machining"] });
  expect(parseGigPosting("need two machinists in Brooklyn, $50/hr").slots).toBe(2);
});

test("a machinist offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a machinist offering machining services"))
    .toMatchObject({ side: "offering", category: "labor_moving", skills: ["machining"] });
});

test("a machinist question is not a gig command and scam cues stay blocked", () => {
  expect(isGigCommand("Do you need two machinists?")).toBe(false);
  expect(parseNaturalGigIntent("I'm a machinist offering wire transfer services")).toBeUndefined();
});
