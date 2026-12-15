import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("an archivist gig reads as writing_ops like proofreader/bookkeeper siblings", () => {
  expect(parseGigPosting("post a gig: need an archivist for family records, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 archivists, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("need two archivists in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
});

test("archivist requests start a gig like sibling roles", () => {
  expect(isGigCommand("need an archivist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a freelance archivist, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 archivists in Brooklyn, $50/hr")).toBe(true);
});

test("an archivist offering services routes like sibling offerers", () => {
  expect(parseNaturalGigIntent("I'm an archivist offering records organization")).toMatchObject({ side: "offering", category: "writing_ops" });
  expect(classify("I'm an archivist offering records organization").desireId).toBe("offer_local_service");
});

test("lookalikes and questions are not archivist gigs", () => {
  expect(isGigCommand("Do you need an archivist?")).toBe(false);
  expect(parseGigPosting("post a gig: need an archiver for my website, $50/hr").category).toBeUndefined();
  expect(parseNaturalGigIntent("I'm an archivist")).toBeUndefined();
});
