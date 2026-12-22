import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an escalator installer gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need an escalator installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need escalator installers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an escalator-installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need escalator-installers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an escalator technician in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need escalator-technicians in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an escalator repairer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 escalator installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two escalator-installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring an escalator installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring escalator installers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 escalator installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two escalator installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for escalator installers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need escalator installation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need escalator-installation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need escalator installing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need escalator repair in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need escalator-repairing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need escalator maintenance in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an escalator installer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three escalator installers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no escalator installers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no escalator installation needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no escalator-installing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not escalator repair")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: escalator installers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: escalator installers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: escalator installers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: an escalator installer is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: an escalator-installer isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: escalator installers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: escalator installers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: escalator installers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: escalator installers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: escalator installers will no longer be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: escalator installers are never required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: escalator installers won't ever be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: escalator installation is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: escalator-installing isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: escalator repairing is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an escalator installerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need escalator installationx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an escalator in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an installer in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need an escalator installer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need escalator installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for escalator-installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring an escalator installer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring escalator installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 escalator installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two escalator installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two escalator installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an escalator installer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("bare singular escalator roles are gig commands", () => {
  expect(isGigCommand("need escalator installer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("seeking escalator technician in Brooklyn")).toBe(true);
});
