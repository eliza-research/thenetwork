import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an antenna installer gig reads as labor_moving like a roofer gig", () => {
  expect(parseGigPosting("post a gig: need an antenna installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need antenna installers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an antenna-installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need antenna-installers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 antenna installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two antenna-installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring an antenna installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring antenna installers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 antenna installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for antenna installers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need antenna installation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need antenna-installation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need antenna installing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need antenna-installing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a roofer in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an antenna installer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three antenna installers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no antenna installers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no antenna installation needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no antenna-installing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not antenna installation")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: antenna installers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: antenna installers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: antenna installers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: antenna installers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: antenna installers not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: antenna installers no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: antenna installers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, antenna installers not needed")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, antenna installers no longer required")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: an antenna installer is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: an antenna-installer isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: antenna installation is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: antenna-installing isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: antenna installing is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an antenna installer assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need an antenna installer helper in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need antenna installation assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need an antenna installerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need antenna installationx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an antenna in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an installer in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need an antenna installer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need antenna installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for antenna-installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring an antenna installer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring antenna installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 antenna installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two antenna installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two antenna installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an antenna installer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
