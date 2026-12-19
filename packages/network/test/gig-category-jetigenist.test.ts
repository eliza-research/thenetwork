import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a jetigenist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a jetigenist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 jetigenists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a jetigen player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two jetigen players in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare jetigen or a jetigenist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a jetigen in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a jetigenistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need two jetigenists in Brooklyn, $50/hr"))
    .toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 jetigen players in Brooklyn, $50/hr"))
    .toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a jetigenist"))
    .toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two jetigenists, need three tutors"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no jetigenists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for three jetigenists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for three jetigenists").slots).toBeUndefined();
});

test("a singular jetigenist request starts a gig like the counted form", () => {
  expect(isGigCommand("need a jetigenist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a jetigen player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a freelance jetigenist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 jetigenists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a jetigenist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", title: "jetigenist", rateUnit: "hourly", rateMinCents: 5000,
  });
});

test("a question about a jetigenist is not a gig command", () => {
  expect(isGigCommand("Do you need a jetigenist?")).toBe(false);
  expect(isGigCommand("need a jetigenist?")).toBe(false);
  expect(isGigCommand("Do you need two jetigenists?")).toBe(false);
});

test.each([
  ["need two jetigenists", "creative", 2],
  ["need a jetigen player", "creative", 1],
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
