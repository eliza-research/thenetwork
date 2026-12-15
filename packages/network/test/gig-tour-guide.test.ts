import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a tour guide gig reads as event_staff with a tour_guiding skill, like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a tour guide in Brooklyn, $50/hr")).toMatchObject({
    title: "tour guide", category: "event_staff", skills: ["tour_guiding"],
  });
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr")).toMatchObject({
    category: "event_staff", skills: ["bartending"],
  });
});

test("counted tour guides read as slots, digit or spelled, and start gig intake", () => {
  expect(isGigCommand("need a tour guide in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 tour guides in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two tour guides in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 tour guides in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "event_staff", skills: ["tour_guiding"],
  });
  expect(parseGigPosting("need two tour guides in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 tour guides in Brooklyn, $50/hr").slots).toBe(2);
});

test("a tour guide offering guided tours reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a tour guide offering guided tours this weekend")).toMatchObject({
    side: "offering", category: "event_staff", skills: ["tour_guiding"],
  });
  expect(parseNaturalGigIntent("offering guided tours this weekend")).toMatchObject({
    side: "offering", category: "event_staff", skills: ["tour_guiding"],
  });
});

test("questions and refused tour guides do not start or fill a gig", () => {
  expect(isGigCommand("Do you need two tour guides?")).toBe(false);
  expect(isGigCommand("need a tour guide?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 bartenders, not 2 tour guides, in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "event_staff", skills: ["bartending"],
  });
  expect(parseGigPosting("post a gig: need a tour guide in Brooklyn, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tour guidebook in Brooklyn, $50/hr").category).toBeUndefined();
});
