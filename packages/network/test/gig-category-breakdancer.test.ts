import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a breakdancer gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need a breakdancer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a break-dancer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a break dancer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need breakdancers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 breakdancers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two break-dancers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need breakdancing in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need break-dancing in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("bare-plural breakdancer requests start a gig", () => {
  expect(isGigCommand("need breakdancers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for break-dancers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring break dancers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a breakdancer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a breakdancer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need breakdancers?")).toBe(false);
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a breakdancer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not breakdancing")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no breakdancers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no breakdancing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: breakdancers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: breakdancers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: breakdancers are no longer wanted").category).toBeUndefined();
  expect(parseGigPosting("post a gig: breakdancing is not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for two breakdancers")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: need a tutor for two breakdancers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need help for two breakdancers").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a breakdancerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need breakdancingx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
