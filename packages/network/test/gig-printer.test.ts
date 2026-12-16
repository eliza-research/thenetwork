import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a printer gig reads as creative like other print trades", () => {
  expect(parseGigPosting("post a gig: need a printer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 printers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a printer offering their work reads as a local service offering", () => {
  expect(parseNaturalGigIntent("I'm a printer offering letterpress help")).toMatchObject({
    side: "offering",
    category: "creative",
  });
  expect(classify("I'm a printer offering letterpress help").desireId).toBe("offer_local_service");
});

test("the printer device does not read as a gig role", () => {
  expect(isGigCommand("my printer is broken, can you fix it?")).toBe(false);
  expect(isGigCommand("the office printer is out of ink")).toBe(false);
  expect(parseNaturalGigIntent("my printer is out of ink")).toBeUndefined();
  expect(classify("my printer is out of ink").desireId).not.toBe("offer_local_service");
});

test("a stated printer count reaches the confirmed gig", async () => {
  expect(isGigCommand("need a printer in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need two printers?")).toBe(false);
  expect(isGigCommand("need a printerx in Brooklyn, $50/hr")).toBe(false);
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two printers in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
