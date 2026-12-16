import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a nurse gig reads as general_task", () => {
  expect(parseGigPosting("post a gig: need a nurse in Brooklyn, $50/hr").category).toBe("general_task");
  expect(parseGigPosting("post a gig: need 2 nurses in Brooklyn, $50/hr").category).toBe("general_task");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a nurse offering their work reads as a local service offering", () => {
  expect(parseNaturalGigIntent("I'm a nurse offering home-care help")).toMatchObject({
    side: "offering",
    category: "general_task",
  });
  expect(classify("I'm a nurse offering home-care help").desireId).toBe("offer_local_service");
});

test("a stated nurse count reaches the confirmed gig", async () => {
  expect(isGigCommand("need a nurse in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need two nurses?")).toBe(false);
  expect(isGigCommand("need a nursex in Brooklyn, $50/hr")).toBe(false);
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two nurses in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "general_task", slots: 2 }]);
});
