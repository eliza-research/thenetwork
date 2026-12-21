import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an escape artist gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need an escape artist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an escape-artist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 escape artists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two escape artists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need an escapologist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need escapologists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an escape act in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need escape acts in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an escape-act in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an escape performance in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need escape performances in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need escape-performance in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need escape artist work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need escape-artist-work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need escape artist working in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need escapology in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an escape artist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three escape artists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no escape artists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no escape act needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no escape performance needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no escape artist work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no escapology needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not an escape act")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not escape-performance").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not escapology").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need an escape artistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need escapologyx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an escape in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need an escape artist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need an escape-artist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two escape artists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an escape artist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
