import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("an animator gig reads as creative like an illustrator gig", () => {
  expect(parseGigPosting("post a gig: need an animator in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need animation in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an illustrator in Brooklyn, $50/hr").category).toBe("creative");
});

test("animator intake starts like other singular and counted gig roles", () => {
  expect(isGigCommand("I need an animator")).toBe(true);
  expect(isGigCommand("looking for 2 animators")).toBe(true);
  expect(isGigCommand("Do you need two animators?")).toBe(false);
  expect(isGigCommand("I need an animated explainer video")).toBe(false);
});

test("an animator offering animation reads as a local service offer", () => {
  const phrase = "I'm an animator offering animation";
  const c = classify(phrase);
  expect(c.kind).toBe("people_request");
  expect(c.desireId).toBe("offer_local_service");
  expect(parseNaturalGigIntent(phrase)).toMatchObject({ side: "offering", category: "creative" });
  expect(parseNaturalGigIntent("I'm an animator")).toBeUndefined();
  expect(classify("I'm an animator").desireId).not.toBe("offer_local_service");
});

test("a stated animator count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two animators in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
