import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("appliance repair technicians count as gig slots like other trades", () => {
  expect(isGigCommand("need 2 appliance repair technicians in Brooklyn, $60/hr")).toBe(true);
  expect(parseGigPosting("need 2 appliance repair technicians in Brooklyn, $60/hr")).toMatchObject({
    slots: 2, category: "labor_moving", skills: ["appliance_repair"],
  });
  expect(parseGigPosting("post a gig: need two appliance-repair techs in Brooklyn, $60/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 electricians in Brooklyn, $60/hr").slots).toBe(2);
});

test("a single appliance repair technician reaches gig intake", () => {
  expect(isGigCommand("need an appliance repair technician in Brooklyn, $60/hr")).toBe(true);
  expect(parseGigPosting("need an appliance repair technician in Brooklyn, $60/hr")).toMatchObject({
    category: "labor_moving", skills: ["appliance_repair"],
  });
  expect(isGigCommand("Do you need an appliance repair technician?")).toBe(false);
});

test("appliance repair offers parse as natural gig intent", () => {
  expect(parseNaturalGigIntent("I'm an appliance repair technician offering appliance repair services, $60/hr"))
    .toMatchObject({ side: "offering", category: "labor_moving", skills: ["appliance_repair"] });
  expect(parseNaturalGigIntent("offering appliance repair services in Brooklyn, $60/hr")?.side).toBe("offering");
});

test("refused appliance repair roles and prices are not slots", () => {
  expect(parseGigPosting("post a gig: need 2 movers in Brooklyn, no appliance repair technicians, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: $75 appliance repair technician in Brooklyn").slots).toBeUndefined();
});
