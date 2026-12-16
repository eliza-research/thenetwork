import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a zookeeper gig reads as labor_moving like a painter gig", () => {
  expect(parseGigPosting("post a gig: need a zookeeper in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 zookeepers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a zookeeperx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("zookeeper counts, starts, and refusals are read like other counted roles", () => {
  expect(parseGigPosting("post a gig: need two zookeepers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need 3 zookeepers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 3 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a zookeeper")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no zookeepers needed").category).toBeUndefined();
  expect(isGigCommand("need a zookeeper in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 zookeepers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two zookeepers?")).toBe(false);
  expect(isGigCommand("need a zookeeperx in Brooklyn, $50/hr")).toBe(false);
});

test("a zookeeper offering their work reads as a local service offering", () => {
  expect(parseNaturalGigIntent("I'm a zookeeper offering animal care help")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a zookeeper offering animal care help").desireId).toBe("offer_local_service");
});

test("a stated zookeeper count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two zookeepers in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "labor_moving", slots: 2 }]);
});
