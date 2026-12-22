import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a carpet installer gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a carpet installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need carpet installers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpet-installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need carpet-installers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 carpet installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two carpet-installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a carpet installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring carpet installers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 carpet installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two carpet installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for carpet installers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need carpet installation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need carpet-installation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need carpet installing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need carpet-installing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a carpet installer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three carpet installers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no carpet installers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no carpet installation needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no carpet-installing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not carpet installation")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: carpet installers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: carpet installers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: carpet installers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a carpet installer is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a carpet-installer isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: carpet installers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: carpet installers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: carpet installers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: carpet installers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: carpet installation is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: carpet-installing isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: carpet installing is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a carpet installerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need carpet installationx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need carpet in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an installer in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a carpet installer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need carpet installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for carpet-installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a carpet installer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring carpet installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 carpet installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two carpet installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two carpet installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a carpet installer?")).toBe(false);
});

test("never refusal frames for carpet installers", () => {
  expect(parseGigPosting("post a gig: carpet installers are never needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: carpet installation will never be required").category).toBeUndefined();
});

test("won't-ever refusal frame for carpet installers", () => {
  expect(parseGigPosting("post a gig: carpet installers won't ever be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: carpet installation won't ever be required").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
