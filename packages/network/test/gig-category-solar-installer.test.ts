import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a solar installer gig reads as labor_moving like an exterminator gig", () => {
  expect(parseGigPosting("post a gig: need a solar installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 solar installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two solar installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a solar-installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a solarinstaller in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a solar_installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need solar installation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need solar-installation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need solar installing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need solarinstallation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need solar_installation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need solar install in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a solar installer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three solar installers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no solar installers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no solar installation needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not solar installation")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not solar-installation").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not solarinstallation").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not solar_installation").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a solarinstallerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need solar installationx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a solar panel in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a solar panel installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 solar panel installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: no solar panel installers needed").category).toBeUndefined();
  expect(isGigCommand("need a solar panel installer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a solar installer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a solar-installer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two solar installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a solar installer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
