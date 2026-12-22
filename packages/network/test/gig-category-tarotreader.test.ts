import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tarot reader gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need a tarotreader in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need tarotreaders in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tarot reader in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tarot-reader in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tarot readers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two tarot readers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need tarotreading in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need tarot reading in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need tarot-reading in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need tarot readings in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a tarot reader")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three tarot readers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no tarot readers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no tarotreading needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no tarot reading needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not tarot reading")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not tarot-reading").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tarotreaderx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need tarot readingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need tarot in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a reader in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a tarot reader in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a tarotreader in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two tarot readers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a tarot reader?")).toBe(false);
});

test("review regression cases", () => {
  expect(parseGigPosting("post a gig: need a tarot card reader in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tarot-card reader in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tarot card readers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need tarot card reading in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need tarot-card readings in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tarot card readerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no tarot card readers needed").category).toBeUndefined();
  expect(isGigCommand("need a tarot card reader in Brooklyn, $50/hr")).toBe(true);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
