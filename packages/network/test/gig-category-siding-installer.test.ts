import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a siding installer gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a siding installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a siding-installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 siding installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two siding installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need siding installation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need siding-installation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need siding installing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need siding work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need siding-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need siding working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a siding installer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three siding installers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no siding installers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no siding installation needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no siding-installation needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no siding work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not siding installation")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not siding work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a siding installerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need siding installationx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need siding in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a siding installer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a siding-installer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two siding installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a siding installer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a roofer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("joined and underscore spellings route through gig intake", () => {
  expect(parseGigPosting("post a gig: need sidinginstaller in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need siding_installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need sidinginstallation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need sidingwork in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 sidinginstallers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two siding_installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(isGigCommand("need a sidinginstaller in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not sidinginstallation in Brooklyn, $50/hr")).toMatchObject({ category: "tutoring", slots: 2 });
});
