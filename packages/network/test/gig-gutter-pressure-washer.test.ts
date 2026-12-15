import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a gutter cleaner or pressure washer gig reads as labor_moving like a mover gig", () => {
  for (const [request, skill] of [
    ["need a gutter cleaner in Brooklyn, $50/hr", "gutter_cleaning"],
    ["need a pressure washer in Brooklyn, $50/hr", "pressure_washing"],
    ["looking for a freelance gutter-cleaner in Brooklyn, $50/hr", "gutter_cleaning"],
    ["seeking a pressure-washer in Brooklyn, $50/hr", "pressure_washing"],
  ] as const) {
    expect(isGigCommand(request)).toBe(true);
    const draft = parseGigPosting(request);
    expect(draft.category).toBe("labor_moving");
    expect(draft.skills).toEqual([skill]);
    expect(draft.slots).toBeUndefined();
  }
  expect(parseGigPosting("post a gig: need gutter cleaning in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need pressure washing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a stated gutter cleaner or pressure washer count reads as slots, digit or spelled", () => {
  for (const [request, slots, skill] of [
    ["need 2 gutter cleaners in Brooklyn, $50/hr", 2, "gutter_cleaning"],
    ["need two gutter cleaners in Brooklyn, $50/hr", 2, "gutter_cleaning"],
    ["need 3 pressure washers in Brooklyn, $50/hr", 3, "pressure_washing"],
    ["need three pressure washers in Brooklyn, $50/hr", 3, "pressure_washing"],
    ["need two freelance pressure washers in Brooklyn, $50/hr", 2, "pressure_washing"],
  ] as const) {
    expect(isGigCommand(request)).toBe(true);
    const draft = parseGigPosting(request);
    expect(draft).toMatchObject({ slots, category: "labor_moving" });
    expect(draft.skills).toEqual([skill]);
  }
});

test("a gutter cleaner or pressure washer offering work reads as an offering", () => {
  for (const [body, skill] of [
    ["I'm a gutter cleaner offering gutter cleaning in Brooklyn, $50/hr", "gutter_cleaning"],
    ["I'm a pressure washer offering pressure washing in Brooklyn, $50/hr", "pressure_washing"],
    ["selling gutter cleaning in Brooklyn, $50/hr", "gutter_cleaning"],
    ["selling pressure washing in Brooklyn, $50/hr", "pressure_washing"],
  ] as const) {
    const intent = parseNaturalGigIntent(body);
    expect(intent).toMatchObject({ side: "offering", category: "labor_moving" });
    expect(intent?.skills).toEqual([skill]);
  }
});

test("lookalikes, refusals, and questions do not start or count these gigs", () => {
  expect(isGigCommand("need a washer in Brooklyn, $50/hr")).toBe(false);
  expect(isGigCommand("need 2 washers in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 washers in Brooklyn, $50/hr").slots).toBeUndefined();
  expect(isGigCommand("need a gutter in Brooklyn, $50/hr")).toBe(false);
  expect(isGigCommand("need a guttercleaner in Brooklyn, $50/hr")).toBe(false);
  expect(parseNaturalGigIntent("I'm a washer offering washing in Brooklyn, $50/hr")).toBeUndefined();
  expect(isGigCommand("Do you need a gutter cleaner?")).toBe(false);
  expect(isGigCommand("Need two pressure washers?")).toBe(false);
  expect(parseGigPosting("post a gig: need two tutors, not 3 gutter cleaners, $50/hr in Brooklyn"))
    .toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need two tutors, not three pressure washers, $50/hr in Brooklyn").skills)
    .toEqual(["tutoring"]);
  expect(parseGigPosting("post a gig: no gutter cleaners needed, $50/hr in Brooklyn").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no pressure washers needed, $50/hr in Brooklyn").skills).toBeUndefined();
});

test("a stated gutter cleaner count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two gutter cleaners in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "labor_moving", slots: 2 }]);
});
