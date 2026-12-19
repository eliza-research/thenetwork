import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a pedologist gig reads as labor_moving like other on-site field roles", () => {
  expect(parseGigPosting("post a gig: need a pedologist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 pedologists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two pedologists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a pedologist in Brooklyn, $50/hr").skills).toContain("pedology");
});

test("a pedologist request starts a gig; a question or lookalike does not", () => {
  expect(isGigCommand("need a pedologist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 pedologists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a pedologist?")).toBe(false);
  expect(parseGigPosting("post a gig: need a pedologistx, $50/hr").category).toBeUndefined();
});

test("a refused pedologist supplies neither category nor count", () => {
  expect(parseGigPosting("post a gig: no pedologists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a pedologist")).toMatchObject({ category: "tutoring", slots: 2 });
});

test("a pedologist offering reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a pedologist offering soil surveys")).toMatchObject({
    side: "offering", category: "labor_moving", skills: ["pedology"],
  });
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test.each([
  ["need two pedologists", "labor_moving", 2],
  ["need a pedologist", "labor_moving", 1],
] as const)("the poster confirms the requested worker count for %s", async (request, category, slots) => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", request + " in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category, slots }]);
});
