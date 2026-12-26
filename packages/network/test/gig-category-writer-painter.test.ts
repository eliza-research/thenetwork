import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a writer gig reads as writing_ops like a copywriter or editor gig", () => {
  expect(parseGigPosting("post a gig: need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need writing help in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a copywriter in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need an editor in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("a painter gig reads as labor_moving like a painting gig", () => {
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 painters in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need painting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a mural stays creative and payment in writing does not change a gig category", () => {
  expect(parseGigPosting("post a gig: need a mural painter in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a cleaner, $50/hr in Brooklyn, confirm in writing").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a helper, $50/hr in Brooklyn, confirm in writing").category).toBeUndefined();
});

test("a stated writer count reaches the confirmed gig", async () => {
  expect(isGigCommand("Do you need two writers?")).toBe(false);
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two writers in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "writing_ops", slots: 2 }]);
});

test("a singular writer or copywriter request starts a gig like the counted form", () => {
  expect(isGigCommand("need a writer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a copywriter, remote, $50/hr")).toBe(true);
  expect(isGigCommand("need a freelance writer in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a writer in Brooklyn, $50/hr")).toMatchObject({
    category: "writing_ops", title: "writer", rateUnit: "hourly", rateMinCents: 5000,
  });
  expect(parseGigPosting("looking for a copywriter, remote, $50/hr")).toMatchObject({
    category: "writing_ops", title: "copywriter", mode: "remote", skills: ["copywriting"],
  });
});

test("counted copywriters read as slots like counted writers", () => {
  expect(isGigCommand("need 2 copywriters in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need two copywriters in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "writing_ops",
  });
});

test("a question about a writer is not a gig command", () => {
  expect(isGigCommand("Do you need a writer?")).toBe(false);
  expect(isGigCommand("need a writer?")).toBe(false);
  expect(isGigCommand("need a server for my website")).toBe(false);
});

test("a stated role takes priority over a skill preference", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr, photography experience a plus"))
    .toMatchObject({ title: "bartender", category: "event_staff" });
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr, photography experience a plus"))
    .toMatchObject({ title: "tutor", category: "tutoring" });
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
  expect(parseNaturalGigIntent("I'm a trainer offering sessions in Brooklyn, $50/hr"))
    .toMatchObject({ side: "offering", category: "tutoring" });
});
