import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a countertop installer gig reads as labor_moving like a tiler gig", () => {
  expect(parseGigPosting("post a gig: need a countertop installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a countertop-installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 countertop installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two countertop-installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need countertop installation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need countertop-installation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tiler in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a countertop installer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three countertop installers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no countertop installers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no countertop installation needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no countertop-installation needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not countertop installation")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a countertop installerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need countertop installationx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a countertop in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an installer in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a countertop installer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a countertop-installer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two countertop installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a countertop installer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test.each(["countertop installation is not needed", "countertop-installation isn\u2019t needed"])(
  "refused activity does not displace the requested tutoring activity: %s",
  activity => {
    const body = `post a gig: need tutoring in Brooklyn, $50/hr. ${activity}`;
    expect(isGigCommand(body)).toBe(true);
    expect(parseGigPosting(body).category).toBe("tutoring");
  },
);
