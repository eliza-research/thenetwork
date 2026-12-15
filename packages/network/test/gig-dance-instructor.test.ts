import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a dance instructor or teacher gig reads as tutoring with its skill and slots", () => {
  expect(isGigCommand("need a dance instructor in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a dance instructor in Brooklyn, $50/hr")).toMatchObject({
    title: "dance instructor", category: "tutoring", skills: ["dance_instruction"],
  });
  expect(isGigCommand("need 2 dance instructors in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 dance instructors in Brooklyn, $50/hr")).toMatchObject({
    category: "tutoring", slots: 2, skills: ["dance_instruction"],
  });
  expect(isGigCommand("need two dance teachers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two dance teachers in Brooklyn, $50/hr")).toMatchObject({
    category: "tutoring", slots: 2, skills: ["dance_instruction"],
  });
});

test("a choreographer gig reads as creative with its skill and slots", () => {
  expect(isGigCommand("need a choreographer in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a choreographer in Brooklyn, $50/hr")).toMatchObject({
    title: "choreographer", category: "creative", skills: ["choreography"],
  });
  expect(isGigCommand("need 2 choreographers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 choreographers in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", slots: 2, skills: ["choreography"],
  });
});

test("dance roles offering work read as natural gig offers", () => {
  expect(parseNaturalGigIntent("I'm a dance teacher available for private sessions")).toMatchObject({
    side: "offering", category: "tutoring", skills: ["dance_instruction"],
  });
  expect(parseNaturalGigIntent("I'm a choreographer available for wedding routines")).toMatchObject({
    side: "offering", category: "creative", skills: ["choreography"],
  });
});

test("lookalikes, questions, and refused dance roles do not read as dance gigs", () => {
  expect(isGigCommand("need a dance instructorx in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("need a dance instructorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("Do you need a dance instructor?")).toBe(false);
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr, no dance instructors").skills)
    .toEqual(["tutoring"]);
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr, no choreographers").skills)
    .toBeUndefined();
});
