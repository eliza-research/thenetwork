import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a jeweler or goldsmith gig reads as creative like a stylist or floral gig", () => {
  expect(parseGigPosting("post a gig: need a jeweler in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a jeweller in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a goldsmith in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need jewelry repair in Brooklyn, $50/hr").category).toBe("creative");
});

test("jeweler and goldsmith requests reach gig intake, singular and counted", () => {
  expect(isGigCommand("need a jeweler in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a goldsmith in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 jewelers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 jewelers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need two goldsmiths in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two jewelers?")).toBe(false);
});

test("a jeweler or goldsmith offering work reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a jeweler offering custom rings")).toMatchObject({ side: "offering", category: "creative" });
  expect(parseNaturalGigIntent("I'm a goldsmith offering custom jewelry")).toMatchObject({ side: "offering", category: "creative" });
});

test("a stated jeweler count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two jewelers in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
