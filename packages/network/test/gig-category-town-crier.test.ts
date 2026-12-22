import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a town crier gig reads as event_staff like an usher gig", () => {
  expect(parseGigPosting("post a gig: need a town crier in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need town criers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a town-crier in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need town-criers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a towncrier in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need towncriers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 town criers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two town-criers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a town crier in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: hiring town criers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: hiring 2 town criers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: looking for town criers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need town crying in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need town-crying in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need towncrying in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need an usher in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a town crier")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three town criers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no town criers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no town crying needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no town-crying needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not town crying")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: town criers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: town criers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: town criers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a town crier is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a town-crier isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: town crying is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: town-crying isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: towncrying is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a town crierx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need town cryingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a town in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a crier in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a town crier in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need town criers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for town-criers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a town crier in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring town criers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 town criers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two town criers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two town criers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a town crier?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("postposed refusal without copula does not supply category", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, town criers not needed").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: town criers no longer required").category).toBeUndefined();
});

test("future-auxiliary refusal does not supply category", () => {
  expect(parseGigPosting("post a gig: town criers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: town criers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, town criers will not be needed").category).toBe("tutoring");
});
