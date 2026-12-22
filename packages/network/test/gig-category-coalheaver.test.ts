import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a coalheaver gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a coalheaver in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need coalheavers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a coal-heaver in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need coal-heavers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a coal heaver in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need coal heavers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 coalheavers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two coal-heavers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a coalheaver in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring coalheavers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 coalheavers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for coalheavers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need coalheaving in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need coal-heaving in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need coal heaving in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a coalheaver")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three coalheavers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no coalheavers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no coalheaving needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no coal-heaving needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not coalheaving")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: coalheavers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coalheavers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coalheavers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a coalheaver is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a coal-heaver isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coalheaving is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coal-heaving isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coal heaving is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a coalheaverx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need coalheavingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need coal in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a heaver in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a coalheaver in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need coalheavers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for coal-heavers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a coalheaver in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring coalheavers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 coalheavers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two coalheavers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two coalheavers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a coalheaver?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("postposed refusal without copula does not supply category", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, coal heavers not needed").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: coal heavers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coal heavers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coal heavers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coal heavers will not be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coal heavers won't be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, coal heavers will not be needed")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, coal heavers won't be required")).toMatchObject({ category: "tutoring", slots: 2 });
});

test("a full-time salaried coalheaver opening is not a gig command", () => {
  expect(isGigCommand("Hiring a coalheaver, full-time, $80k-$95k, onsite in Brooklyn")).toBe(false);
  expect(isGigCommand("post a gig: hiring a coalheaver, full-time, $80k-$95k, onsite in Brooklyn")).toBe(true);
  expect(isGigCommand("hiring a coalheaver in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 movers for a full-time warehouse project, $80k budget")).toBe(true);
});
