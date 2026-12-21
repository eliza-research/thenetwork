import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an air traffic controller gig reads as writing_ops like a dispatcher gig", () => {
  expect(parseGigPosting("post a gig: need an air traffic controller in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need an air-traffic controller in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need an air traffic-controller in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 air traffic controllers in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two air traffic controllers in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need air traffic control in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need air-traffic control in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need air traffic-control in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need an assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an air traffic controller")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three air traffic controllers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no air traffic controllers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no air traffic control needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not air traffic control")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need an air traffic controllerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need air traffic controlx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a controller in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need air traffic in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need an air traffic controller in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need an air-traffic controller in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two air traffic controllers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an air traffic controller?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("joined and underscore spellings route through gig intake", () => {
  expect(parseGigPosting("post a gig: need an airtraffic controller in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need an air trafficcontroller in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need an air_traffic_controller in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need airtraffic control in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 airtraffic controllers in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two air_traffic_controllers in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(isGigCommand("need an airtraffic controller in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not air_traffic_control in Brooklyn, $50/hr")).toMatchObject({ category: "tutoring", slots: 2 });
});
