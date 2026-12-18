import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a kotsuzumiist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a kotsuzumiist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 kotsuzumiists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted kotsuzumiists read as slots", () => {
  expect(isGigCommand("need 2 kotsuzumiists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need two kotsuzumiists in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
});

test("a singular kotsuzumiist request starts a gig like the counted form", () => {
  expect(isGigCommand("need a kotsuzumiist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a freelance kotsuzumiist, remote, $50/hr")).toBe(true);
  expect(parseGigPosting("need a kotsuzumiist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", title: "kotsuzumiist", rateUnit: "hourly", rateMinCents: 5000,
  });
});

test("a refused kotsuzumiist or a question does not start or categorize a gig", () => {
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, not a kotsuzumiist").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 helpers in Brooklyn, $50/hr, no kotsuzumiists").category).toBeUndefined();
  expect(isGigCommand("Do you need a kotsuzumiist?")).toBe(false);
  expect(isGigCommand("need a kotsuzumiist?")).toBe(false);
});

test("the bare instrument or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a kotsuzumi in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a kotsuzumiistx in Brooklyn, $50/hr").category).toBeUndefined();
});
