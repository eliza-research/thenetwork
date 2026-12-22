import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a floor layer gig reads as labor_moving like a bricklayer gig", () => {
  expect(parseGigPosting("post a gig: need a floor layer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 floor layers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two floor layers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a floor-layer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a floorlayer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a floor_layer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need floor laying in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need floor-laying in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need floorlaying in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need floor_laying in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need floor laying work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need floor-laying-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need floorlayingwork in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need floor_laying_work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need floor layer work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a floor laid in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a bricklayer in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a floor layer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three floor layers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no floor layers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no floor laying needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no floor laying work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not floor laying")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not floor-laying-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not floorlayingwork").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not floor_laying_work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not floor-laying").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a floorlayerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need floorlayingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a floor in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a floor layer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a floor-layer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two floor layers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a floor layer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tiler in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
