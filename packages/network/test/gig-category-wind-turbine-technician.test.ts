import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a wind turbine technician gig reads as labor_moving like an exterminator gig", () => {
  expect(parseGigPosting("post a gig: need a wind turbine technician in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 wind turbine technicians in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two wind turbine technicians in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a wind-turbine technician in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a wind_turbine_technician in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a windturbinetechnician in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a wind turbine tech in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 wind turbine techs in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a wind tech in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need wind turbine maintenance in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need wind-turbine repair in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need wind_turbine_servicing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need windturbineinstallation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need wind turbine installing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a wind turbine technician")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three wind turbine technicians").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no wind turbine technicians needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no wind turbine maintenance needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not wind turbine maintenance")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not wind-turbine-maintenance").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not windturbinerepair").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not wind_turbine_repair").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a wind turbine in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a windturbinetechnicianx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need wind turbine maintenancex in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need wind turbine technology in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a wind turbine technician in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a wind-turbine tech in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two wind turbine technicians in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a wind turbine technician?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
