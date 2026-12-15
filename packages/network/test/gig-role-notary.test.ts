import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a notary or notary public gig reads like other gig roles", () => {
  expect(isGigCommand("need a notary in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a notary public in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a notary in Brooklyn, $50/hr")).toMatchObject({
    title: "notary", category: "writing_ops", skills: ["notary"],
  });
  expect(parseGigPosting("need a notary public in Brooklyn, $50/hr")).toMatchObject({
    title: "notary public", category: "writing_ops", skills: ["notary"],
  });
});

test("counted notaries read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 notaries in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two notaries public in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 notaries in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "writing_ops", skills: ["notary"],
  });
  expect(parseGigPosting("need two notaries public in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "writing_ops", skills: ["notary"],
  });
  expect(parseGigPosting("post a gig: need 2 notary publics in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "writing_ops", skills: ["notary"],
  });
});

test("a notary offering services reads as a gig offerer", () => {
  expect(parseNaturalGigIntent("I'm a notary offering services in Brooklyn")).toMatchObject({
    side: "offering", category: "writing_ops", skills: ["notary"],
  });
  expect(parseNaturalGigIntent("I'm a notary public offering services in Brooklyn")).toMatchObject({
    side: "offering", category: "writing_ops", skills: ["notary"],
  });
});

test("lookalikes, questions, and refused notaries do not read as the role", () => {
  expect(isGigCommand("need a notaryx in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("need a notaryx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need 2 notaryxs in Brooklyn, $50/hr")).toBe(false);
  expect(isGigCommand("Do you need two notaries?")).toBe(false);
  expect(isGigCommand("need a notary public?")).toBe(false);
  expect(parseGigPosting("post a gig: need a photographer, no notary, in Brooklyn, $50/hr")).toMatchObject({
    category: "photography", skills: ["photography"],
  });
  expect(parseGigPosting("post a gig: need a photographer, not a notary public, in Brooklyn, $50/hr")).toMatchObject({
    category: "photography", skills: ["photography"],
  });
  expect(parseGigPosting("post a gig: need 2 photographers, no 3 notaries, in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "photography", skills: ["photography"],
  });
  expect(parseGigPosting("post a gig: need a photographer, notary benefit included, in Brooklyn, $50/hr")).toMatchObject({
    category: "photography", skills: ["photography"],
  });
});
