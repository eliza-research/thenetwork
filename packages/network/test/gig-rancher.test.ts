import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a rancher gig reads as labor_moving like a gardener or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a rancher in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 ranchers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two ranchers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a rancher offering their work reads as a local service offering", () => {
  expect(parseNaturalGigIntent("I'm a rancher offering cattle help")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a rancher offering cattle help").desireId).toBe("offer_local_service");
});

test("rancher gig intake matches sibling roles, lookalikes and questions do not", () => {
  expect(isGigCommand("need a rancher in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 ranchers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two ranchers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a rancherx in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need a rancherx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("Do you need two ranchers?")).toBe(false);
});
