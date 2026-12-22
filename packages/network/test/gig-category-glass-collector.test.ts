import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a glass collector gig reads as event_staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a glass collector in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need glass collectors in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a glass-collector in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need glass-collectors in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 glass collectors in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two glass-collectors in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a glass collector in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: hiring glass collectors in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: hiring 2 glass collectors in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two glass-collectors in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: looking for glass collectors in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need glass collecting in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need glass-collecting in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a glass collector")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three glass collectors").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no glass collectors needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no glass collecting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no glass-collecting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not glass collecting")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: glass collectors are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: glass collectors aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: glass collectors are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: glass collectors no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: glass collectors not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: glass collectors will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: glass collectors won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a glass collector is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a glass-collector isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a glass collector not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a glass collector will not be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: glass collecting is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: glass-collecting isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: glass collecting is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: glass collecting not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: glass collecting won't be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a glass collectorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need glass collectingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need glass in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a collector in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need collecting in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a glass collector in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a glass-collector in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need glass collectors in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for glass-collectors in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a glass collector in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring glass collectors in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 glass collectors in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two glass collectors in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two glass collectors in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a glass collector?")).toBe(false);
});

test("never and will-no-longer refusal frames for glass collectors", () => {
  expect(parseGigPosting("post a gig: glass collectors will no longer be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: glass collectors are never needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: glass collecting is never required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: glass collectors won't ever be needed").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a barback in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
