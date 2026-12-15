import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a sign painter or signwriter gig reads as creative like a mural gig, counted or singular", () => {
  expect(isGigCommand("need a sign painter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a signwriter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 sign painters in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a sign painter in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a signwriter in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 sign painters in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
  expect(parseGigPosting("post a gig: need two signwriters, remote, $75/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
  expect(parseGigPosting("post a gig: need a mural painter in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a sign painter or signwriter offering services routes like a painter offering services", () => {
  for (const phrase of [
    "I'm a sign painter offering hand-painted shop signs",
    "I'm a signwriter offering hand-painted shop signs",
    "I'm a painter offering house painting",
  ]) {
    expect(classify(phrase).desireId, phrase).toBe("offer_local_service");
    expect(parseNaturalGigIntent(phrase)?.side, phrase).toBe("offering");
  }
  expect(parseNaturalGigIntent("I'm a sign painter offering hand-painted shop signs")).toMatchObject({
    side: "offering", category: "creative",
  });
});

test("questions and sign painter lookalikes do not start a gig", () => {
  expect(isGigCommand("Do you need a sign painter?")).toBe(false);
  expect(isGigCommand("need a sign painterx in Brooklyn, $50/hr")).toBe(false);
  expect(isGigCommand("need a signwriterx in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need a sign painterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseNaturalGigIntent("I'm a sign painterx offering shop signs")).toBeUndefined();
  expect(parseNaturalGigIntent("I'm a sign painter")).toBeUndefined();
});
