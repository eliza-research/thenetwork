import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a chelysist gig reads as creative with the chelys skill, like other musicians", () => {
  expect(parseGigPosting("post a gig: need a chelysist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", skills: ["chelys"],
  });
  expect(parseGigPosting("post a gig: need a chelys player in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", skills: ["chelys"],
  });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("chelysist counts read as slots and reach gig intake", () => {
  expect(isGigCommand("need a chelysist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a chelys player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 chelysists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 chelysists in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative", skills: ["chelys"],
  });
  expect(parseGigPosting("post a gig: need two chelys players in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two chelysists?")).toBe(false);
});

test("a chelysist offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a chelysist available for gigs in Brooklyn")).toMatchObject({
    side: "offering", category: "creative", skills: ["chelys"],
  });
});

test("the bare instrument and lookalikes do not read as a chelysist gig", () => {
  expect(isGigCommand("need a chelys in Brooklyn")).toBe(false);
  expect(parseGigPosting("post a gig: need a chelys in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a chelysistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a chelys playersx in Brooklyn, $50/hr").skills).toBeUndefined();
});
