import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("veterinarian and vet tech gig requests reach gig intake", () => {
  expect(isGigCommand("need a veterinarian in Brooklyn, $80/hr")).toBe(true);
  expect(parseGigPosting("need a veterinarian in Brooklyn, $80/hr")).toMatchObject({
    title: "veterinarian", category: "general_task", skills: ["veterinary"],
  });
  expect(isGigCommand("need a vet tech in Brooklyn, $35/hr")).toBe(true);
});

test("counted veterinarian roles read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 veterinarians in Brooklyn, $80/hr")).toBe(true);
  expect(parseGigPosting("need 2 veterinarians in Brooklyn, $80/hr")).toMatchObject({
    slots: 2, category: "general_task", skills: ["veterinary"],
  });
  expect(parseGigPosting("need two vet techs in Brooklyn, $35/hr")).toMatchObject({
    slots: 2, category: "general_task", skills: ["veterinary"],
  });
  expect(parseGigPosting("post a gig: need 2 veterinary technicians in Brooklyn, $35/hr").slots).toBe(2);
});

test("a veterinarian offering services is a natural gig offerer", () => {
  expect(parseNaturalGigIntent("I'm a veterinarian offering house calls")).toMatchObject({
    side: "offering", category: "general_task", skills: ["veterinary"],
  });
});

test("questions and veterans are not veterinarian gigs", () => {
  expect(isGigCommand("Do you need a veterinarian?")).toBe(false);
  expect(isGigCommand("need a veteran in Brooklyn, $80/hr")).toBe(false);
  expect(parseGigPosting("need a veteran in Brooklyn, $80/hr").skills).toBeUndefined();
});
