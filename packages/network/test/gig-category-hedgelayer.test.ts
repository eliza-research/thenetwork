import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a hedgelayer gig reads as labor_moving like a gardener gig", () => {
  expect(parseGigPosting("post a gig: need a hedgelayer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hedgelayers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a hedge-layer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hedge-layers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a hedge layer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hedge layers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 hedgelayers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two hedge-layers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a hedgelayer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring hedgelayers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 hedgelayers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two hedgelayers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for hedgelayers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hedgelaying in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hedge-laying in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hedge laying in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a hedgelayer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three hedgelayers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no hedgelayers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no hedgelaying needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no hedge-laying needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not hedgelaying")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: hedgelayers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hedgelayers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hedgelayers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hedgelayers are never required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a hedgelayer is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a hedge-layer isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hedgelayers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hedgelayers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hedgelayers never needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hedgelayers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hedgelayers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hedgelayers will no longer be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hedgelayers will never be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hedgelayers won't ever be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hedgelaying is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hedge-laying isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hedgelaying is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a hedgelayerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need hedgelayingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a hedge in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a layer in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a hedgelayer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need hedgelayers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for hedge-layers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a hedgelayer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring hedgelayers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 hedgelayers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two hedgelayers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two hedgelayers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a hedgelayer?")).toBe(false);
});

test("bare-singular hedgelayer requests are gig commands", () => {
  expect(isGigCommand("need hedgelayer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("seeking hedgelayer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for hedgelayer in Brooklyn, $50/hr")).toBe(true);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
