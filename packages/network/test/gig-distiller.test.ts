import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a distiller gig reads as creative like a vintner gig", () => {
  expect(parseGigPosting("post a gig: need a distiller in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 distillers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a distiller offering their work reads as a local service offering", () => {
  expect(parseNaturalGigIntent("I'm a distiller offering small-batch spirits help")).toMatchObject({
    side: "offering",
    category: "creative",
  });
  expect(classify("I'm a distiller offering small-batch spirits help").desireId).toBe("offer_local_service");
});

test("a stated distiller count reaches the confirmed gig", async () => {
  expect(isGigCommand("need a distiller in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need two distillers?")).toBe(false);
  expect(isGigCommand("need a distillerx in Brooklyn, $50/hr")).toBe(false);
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two distillers in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
