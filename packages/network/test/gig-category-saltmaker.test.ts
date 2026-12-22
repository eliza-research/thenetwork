import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a saltmaker gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a saltmaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need saltmakers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a salt-maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need salt-makers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a salt maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need salt makers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 saltmakers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two salt-makers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a saltmaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring saltmakers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 saltmakers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for saltmakers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need saltmaking in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need salt-making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need salt making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a saltmaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three saltmakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no saltmakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no saltmaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no salt-making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not saltmaking")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: saltmakers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: saltmakers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: saltmakers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a saltmaker is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a salt-maker isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: saltmaking is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: salt-making isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: salt making is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: saltmakers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: saltmaker not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: salt-making not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: salt makers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a saltmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need saltmakingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a salt in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a saltmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need saltmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for salt-makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a saltmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring saltmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 saltmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two saltmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two saltmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a saltmaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("a full-time salaried saltmaker opening is not a gig command", () => {
  expect(isGigCommand("Hiring a saltmaker, full-time, $80k-$95k, onsite in Brooklyn")).toBe(false);
  expect(isGigCommand("post a gig: hiring a saltmaker, full-time, $80k-$95k, onsite in Brooklyn")).toBe(true);
  expect(isGigCommand("hiring a saltmaker in Brooklyn, $50/hr")).toBe(true);
});

test("a saltmaker refusal with a future auxiliary does not select labor_moving", () => {
  expect(parseGigPosting("post a gig: saltmakers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: saltmakers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor, two salt makers are not required")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: need a tutor, two salt makers are not required").slots).toBeUndefined();
});

test("counted gigs with a full-time project budget stay gig commands", () => {
  expect(isGigCommand("need 2 movers for a full-time warehouse project, $80k budget")).toBe(true);
  expect(isGigCommand("need two tutors full-time this summer, $10k budget")).toBe(true);
  expect(isGigCommand("Hiring a saltmaker, full-time, $80k-$95k, onsite in Brooklyn")).toBe(false);
});
