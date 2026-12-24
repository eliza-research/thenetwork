import { describe, expect, test } from "vitest";
import { careerSeats } from "@thenetwork/engine";
import { gigFacts, gigFilledTarget, isGigCommand, parseGigPosting, pickGigToClose, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

const person = (id: string, name: string) => ({
  id, name, age: 30, area: "Greenpoint", interests: ["climbing"], skills: ["belaying"],
  wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }],
});

function world() {
  const gigs: GigPosting[] = [];
  let w: Mini;
  w = new Mini([person("mgr", "Morgan Lee")], {
    plans: false, hooks: { postings: true },
    onGigPosting: g => {
      gigs.push(g);
      const facts = gigFacts(g);
      const intentAt = w.intents.findIndex(i => i.id === facts.intent.id);
      if (intentAt >= 0) w.intents[intentAt] = facts.intent; else w.intents.push(facts.intent);
      for (const f of facts.facets) {
        const at = w.facets.findIndex(x => x.id === f.id);
        if (at >= 0) w.facets[at] = f; else w.facets.push(f);
      }
    },
  });
  const last = () => w.to("mgr").at(-1)?.body ?? "";
  return { w, gigs, last };
}

describe("gig read-back corrections", () => {
  test.each([
    ["$50.95/hr", "$50.95", 5095, 5095],
    ["$50.01-$50.49/hr", "$50.01-$50.49", 5001, 5049],
    ["50.50 to 60.75 dollars an hour", "$50.5-$60.75", 5050, 6075],
    ["$60-$80/hr", "$60-$80", 6000, 8000],
  ] as const)("shows the exact rate in the confirmation and posting for %s", async (rate, amount, rateMinCents, rateMaxCents) => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "Need a designer in Brooklyn " + rate);
    expect(last()).toContain(amount + " hourly");
    await w.say("mgr", "yes");
    expect(gigs).toMatchObject([{ rateMinCents, rateMaxCents }]);
    expect(w.facets.map(f => f.value)).toContain("Rate " + amount + "/hr");
  });

  test("a count correction replaces the old slots only after fresh confirmation", async () => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "Need 2 designers in Brooklyn $50/hr");
    expect(last()).toContain("2 slots");
    await w.say("mgr", "yes, 3 slots");
    expect(gigs).toHaveLength(0);
    expect(last()).toContain("3 slots");
    await w.say("mgr", "yes, 3 slots");
    expect(gigs).toMatchObject([{ slots: 3 }]);
  });

  test.each([["0", "two", 2], ["21", "20", 20]] as const)("an invalid count of %s asks for a valid count", async (invalid, correction, slots) => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "Need " + invalid + " designers in Brooklyn $50/hr");
    expect(last()).toContain("whole number from 1 to 20");
    await w.say("mgr", correction);
    expect(gigs).toHaveLength(0);
    expect(last()).toContain(slots + " slots");
    await w.say("mgr", "yes");
    expect(gigs).toMatchObject([{ slots }]);
  });

  test("a yes with another fee, conflicting units or a changed deadline cannot save stale terms", async () => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "Need a designer in Brooklyn $50/hr");
    await w.say("mgr", "yes, $75/hr");
    expect(last()).toContain("$75 hourly");
    await w.say("mgr", "yes, $60/hr-$80/day");
    expect(last()).toContain("What is the pay rate");
    await w.say("mgr", "$90/hr");
    await w.say("mgr", "yes, tomorrow");
    expect(gigs).toHaveLength(0);
    expect(last()).toContain("$90 hourly");
    await w.say("mgr", "yes");
    expect(gigs).toMatchObject([{ rateMinCents: 9000, rateUnit: "hourly", turnaround: "48h" }]);
  });
});

describe("gig location edits", () => {
  test.each([
    ["in Brooklyn", "yes, remote", "remote", "remote"],
    ["remote", "yes, onsite in Brooklyn", "onsite in brooklyn", "onsite"],
    ["in Brooklyn", "yes, hybrid", "hybrid in brooklyn", "hybrid"],
    ["in Brooklyn", "no, remote", "remote", "remote"],
    ["in Brooklyn", "yes, in Williamsburg", "onsite in williamsburg", "onsite"],
  ])("reads back a workplace edit from %s before saving: %s", async (initial, reply, shown, mode) => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "Need a designer " + initial + " $50/hr");
    expect(last()).toMatch(/Ready to post gig: designer/);
    await w.say("mgr", reply);
    expect(gigs).toHaveLength(0);
    expect(last()).toContain(shown);
    await w.say("mgr", "yes");
    expect(gigs).toMatchObject([{ mode }]);
  });

  test("a refusal of the current work mode cannot confirm it", async () => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "Need a designer in Brooklyn $50/hr");
    await w.say("mgr", "yes, not onsite");
    expect(gigs).toHaveLength(0);
    await w.say("mgr", "remote");
    expect(last()).toContain("remote");
    await w.say("mgr", "yes, remote");
    expect(gigs).toMatchObject([{ mode: "remote" }]);
  });

  test("a refusal clears the home flag in the saved posting", async () => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "need a mover in Brooklyn $50/hr at my apartment");
    expect(last()).toMatch(/Ready to post gig: mover/);
    await w.say("mgr", "not at my apartment, venue only");
    await w.say("mgr", "yes");
    expect(gigs).toHaveLength(1);
    expect(gigs[0]!.privateHome).toBeFalsy();
    expect(w.facets.flatMap(f => f.tags)).not.toContain("career:gig_private_home");
  });

  test("a yes that adds a home stop needs fresh confirmation and retains the trust requirement", async () => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "need a mover in Brooklyn $50/hr at the venue");
    await w.say("mgr", "yes, at the venue and at my apartment");
    expect(gigs).toHaveLength(0);
    expect(last()).toMatch(/Ready to post gig: mover/);
    await w.say("mgr", "yes");
    expect(gigs).toHaveLength(1);
    expect(gigs[0]!.privateHome).toBe(true);
    expect(w.facets.flatMap(f => f.tags)).toContain("career:gig_private_home");
  });

  test.each([
    ["at the venue", "no, at my apartment", true],
    ["at the venue", "No, it's at the client's home", true],
    ["at my apartment", "no, at the venue", false],
    ["at my apartment", "no, not at my apartment, venue only", false],
  ] as const)("a no that moves the gig from %s keeps the draft for a read-back: %s", async (initial, reply, privateHome) => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "need a mover in Brooklyn $50/hr " + initial);
    expect(last()).toMatch(/Ready to post gig: mover/);
    await w.say("mgr", reply);
    expect(gigs).toHaveLength(0);
    expect(last()).toMatch(/Ready to post gig: mover/);
    await w.say("mgr", "yes");
    expect(gigs).toHaveLength(1);
    expect(!!gigs[0]!.privateHome).toBe(privateHome);
    expect(w.facets.flatMap(f => f.tags).includes("career:gig_private_home")).toBe(privateHome);
  });

  test.each([
    ["no, $60/hr", "$60 hourly", 6000, 6000, "hourly"],
    ["No, $60-$80/hr", "$60-$80 hourly", 6000, 8000, "hourly"],
    ["no, $300 fixed", "$300 fixed", 30000, 30000, "fixed"],
  ] as const)("a no that changes the rate keeps the draft for a read-back: %s", async (reply, shown, rateMinCents, rateMaxCents, rateUnit) => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "need a mover in Brooklyn $50/hr");
    expect(last()).toMatch(/Ready to post gig: mover/);
    await w.say("mgr", reply);
    expect(gigs).toHaveLength(0);
    expect(last()).toMatch(/Ready to post gig: mover/);
    expect(last()).toContain(shown);
    await w.say("mgr", "yes");
    expect(gigs).toMatchObject([{ rateMinCents, rateMaxCents, rateUnit }]);
  });

  test.each(["no", "no thanks", "no, cancel it", "no, $50/hr", "no thanks, maybe tomorrow", "no thanks, I need a break"])("a no without a rate change still cancels a draft: %s", async reply => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "need a mover in Brooklyn $50/hr");
    await w.say("mgr", reply);
    expect(last()).toBe("OK, I didn't post anything.");
    await w.say("mgr", "yes");
    expect(gigs).toHaveLength(0);
  });

  test.each(["no", "no thanks", "no, cancel it", "no, at my apartment"])("a no without a location change still cancels a home draft: %s", async reply => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "need a mover in Brooklyn $50/hr at my apartment");
    await w.say("mgr", reply);
    expect(last()).toBe("OK, I didn't post anything.");
    await w.say("mgr", "yes");
    expect(gigs).toHaveLength(0);
  });
});

describe("gig close command", () => {
  test("a close text reads the gig back and the yes closes it", async () => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "need a mover in Brooklyn $50/hr");
    expect(last()).toMatch(/Ready to post gig: mover/);
    await w.say("mgr", "yes");
    expect(last()).toMatch(/^Posted gig: mover\./);
    expect(gigs).toHaveLength(1);
    expect(gigs[0]).toMatchObject({ title: "mover", status: "active" });

    await w.say("mgr", "close my mover gig");
    expect(last()).toMatch(/Close your mover gig\?/);
    await w.say("mgr", "maybe");
    expect(last()).toMatch(/Close your mover gig\?/);
    expect(last()).not.toMatch(/pay rate|neighborhood/i);
    await w.say("mgr", "yes");
    expect(last()).toMatch(/^Closed gig: mover\./);
    expect(gigs.at(-1)).toMatchObject({ title: "mover", status: "closed" });
  });

  test("an out-of-range gig rate gets a correction question before the read-back", async () => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "need a mover in Brooklyn $10/hr");
    expect(last()).not.toMatch(/Ready to post gig/);
    expect(last()).toMatch(/between \$15 and \$500/);
    await w.say("mgr", "$50/hr");
    expect(last()).toMatch(/Ready to post gig: mover/);
    await w.say("mgr", "yes");
    expect(last()).toMatch(/^Posted gig: mover\./);
    expect(gigs).toHaveLength(1);
  });

  test("an amount-only correction keeps the prompted gig rate unit", async () => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "need a mover in Brooklyn $10/hr");
    expect(last()).toMatch(/between \$15 and \$500 an hour/);
    await w.say("mgr", "$50");
    expect(last()).toMatch(/Ready to post gig: mover \(\$50 hourly/);
    await w.say("mgr", "yes");
    expect(gigs[0]).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  });

  test("a correction that completes the gig draft is read back at the retry cap", async () => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "post a gig");
    await w.say("mgr", "mover");
    await w.say("mgr", "$10/hr in Brooklyn");
    expect(last()).toMatch(/between \$15 and \$500 an hour/);
    await w.say("mgr", "$50/hr");
    expect(last()).toMatch(/Ready to post gig: mover/);
    await w.say("mgr", "yes");
    expect(gigs).toHaveLength(1);
  });

  test("only a direct close text is a gig close command", () => {
    for (const direct of ["close my mover gig", "close my mover gig please", "please close my mover gig", "take down the bartender gig.", "please take down the bartender gig.", "cancel my gig, thanks", "can you please close my mover gig", "could you please close my mover gig", "can you close my mover gig", "please, close my mover gig", "would you please close my mover gig", "would you close my mover gig", "I want to close my mover gig", "I'd like to close my mover gig", "I need to close my mover gig", "we want to close my mover gig", "delete my mover gig", "please delete my mover gig", "can you please delete my mover gig", "I want to delete my mover gig", "close my mover gig. thanks", "take down the bartender gig. please", "cancel my gig. thanks!"]) {
      expect(isGigCommand(direct), direct).toBe(true);
    }
    for (const indirect of ["close my mover gig please don't", "close my mover gig if nobody replies", "close my mover gig tomorrow", "close my mover gig, don't close it yet", "please close my gig tomorrow", "please close my gig, don't close it yet", "close my mover gig?", "please close my mover gig?", "please close my mover gig please?", "can you please close my gig tomorrow", "could you please close my gig, don't close it yet", "can you please close my mover gig?", "could you please close my mover gig?", "would you close my mover gig?", "would you like to close my mover gig", "would you mind closing my mover gig", "would you close my mover gig tomorrow", "can you post a new gig on weekends?", "can you looking for a mover", "I want to close my mover gig tomorrow", "I want to close my mover gig?", "I want to close my mover gig, don't close it yet", "I don't want to close my mover gig", "how do I close my mover gig", "I want to need a mover", "delete my mover gig tomorrow", "delete my mover gig?", "delete my mover gig, don't delete it yet", "I don't want to delete my mover gig", "how do I delete my mover gig", "close my mover gig. tomorrow", "close my mover gig. thanks for nothing"]) {
      expect(isGigCommand(indirect), indirect).toBe(false);
    }
  });

  test("a first-person want-to text is a gig post command", async () => {
    for (const direct of ["I want to post a new gig", "I'd like to post a new gig", "I need to post a new gig", "we want to post a new gig", "we'd like to post a new gig", "I want to post a gig for a photographer", "I would like to post a new gig", "I want to create a new gig", "I'd like to create a new gig", "I need to create a new gig"]) {
      expect(isGigCommand(direct), direct).toBe(true);
    }
    for (const indirect of ["how do I post a new gig", "I want to post a new gig?", "I want to create a new gig?", "create a gig?", "create a new gig?", "post a gig?", "post a new gig?", "please create a gig?", "create a gig for a photographer?", "New gig?", "Looking for a freelance tutor?", "Seeking a freelance designer?", "Hiring a freelance mover?", "Hiring freelance bartenders?", "Gig posting: photography?"]) {
      expect(isGigCommand(indirect), indirect).toBe(false);
    }
    const { w, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "I want to post a new gig");
    expect(last()).toMatch(/share the gig title\/task/);
  });

  test("a first-person need/looking-for text is a gig post command", async () => {
    for (const direct of ["I need a mover in Brooklyn $50/hr", "I need a bartender for Saturday $150", "We need a mover $100", "I'm looking for a mover in Brooklyn $50/hr", "I am looking for a photographer $200", "I'm seeking a tutor $40/hr", "I need a freelance designer $500", "I need 2 movers $100", "We're seeking a designer $500", "We are looking for a bartender $150"]) {
      expect(isGigCommand(direct), direct).toBe(true);
    }
    for (const indirect of ["I need a mover?", "I'm looking for a mover?", "I need a roommate", "I need a paid gig", "I want to need a mover"]) {
      expect(isGigCommand(indirect), indirect).toBe(false);
    }
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "I need a mover in Brooklyn $50/hr");
    expect(last()).toMatch(/Ready to post gig: mover/);
    await w.say("mgr", "yes");
    expect(last()).toMatch(/^Posted gig: mover\./);
    expect(gigs).toHaveLength(1);
    expect(gigs[0]).toMatchObject({ title: "mover", status: "active" });
  });

  test("a leading please still reads a gig post command and closes an open gig", async () => {
    for (const direct of ["please post a new gig", "please post a gig", "post a new gig", "could you please post a new gig", "can you please post a new gig", "could you post a new gig", "please, post a new gig", "would you please post a new gig", "would you post a new gig", "create a new gig", "could you please create a new gig", "please create a new gig"]) {
      expect(isGigCommand(direct), direct).toBe(true);
    }
    for (const startText of ["please post a new gig", "could you please post a new gig", "would you please post a new gig"]) {
      const { w: wPost, last: lastPost } = world();
      await wPost.onboard("mgr");
      await wPost.say("mgr", startText);
      expect(lastPost(), startText).toMatch(/share the gig title\/task/);
    }
    for (const closeText of ["please close my mover gig", "can you please close my mover gig", "would you please close my mover gig"]) {
      const { w, gigs, last } = world();
      await w.onboard("mgr");
      await w.say("mgr", "need a mover in Brooklyn $50/hr");
      await w.say("mgr", "yes");
      expect(gigs).toHaveLength(1);
      await w.say("mgr", `${closeText}?`);
      expect(last(), `${closeText}?`).not.toMatch(/Close your mover gig\?/);
      await w.say("mgr", closeText);
      expect(last(), closeText).toMatch(/Close your mover gig\?/);
      await w.say("mgr", "yes");
      expect(last(), closeText).toMatch(/^Closed gig: mover\./);
      expect(gigs.at(-1)).toMatchObject({ title: "mover", status: "closed" });
    }
  });

  test("a close text closes a gig whose window has already started", async () => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "need a mover in Brooklyn $50/hr");
    await w.say("mgr", "yes");
    expect(gigs).toHaveLength(1);
    const HOUR = 60 * 60 * 1000;
    const now = w.clock.now();
    const windowStart = now + 3 * HOUR;
    const seeded = w.net.applyGigPosting({ ...gigs[0]!, windowStart, windowEnd: now + 5 * HOUR, updatedAt: now }, "mgr");
    expect(seeded.ok).toBe(true);
    w.clock.set(windowStart + 30 * 60 * 1000);

    await w.say("mgr", "close my mover gig");
    expect(last()).toMatch(/Close your mover gig\?/);
    await w.say("mgr", "yes");
    expect(last()).toMatch(/^Closed gig: mover\./);
    expect(gigs.at(-1)).toMatchObject({ title: "mover", status: "closed" });
  });

  test("the pick needs every named word and refuses an unnamed pick among several gigs", () => {
    const gig = (title: string) => ({ title }) as GigPosting;
    const mover = gig("mover"), bartender = gig("bartender"), moverHelper = gig("mover helper");
    expect(pickGigToClose("", [mover])).toBe(mover);
    expect(pickGigToClose("", [mover, bartender])).toBeUndefined();
    expect(pickGigToClose("mover", [mover, moverHelper])).toBeUndefined();
    expect(pickGigToClose("plumber mover", [mover])).toBeUndefined();
    expect(pickGigToClose("the mover one", [mover, bartender])).toBe(mover);
    expect(pickGigToClose("bartender", [mover])).toBeUndefined();
  });

  test("with several open gigs the close asks which one, retries on mismatch, and closes only the named gig", async () => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "need a mover in Brooklyn $50/hr");
    await w.say("mgr", "yes");
    w.clock.advance(60_000);
    await w.say("mgr", "need a bartender in Brooklyn $40/hr");
    await w.say("mgr", "yes");
    expect(gigs.filter(g => g.status === "active")).toHaveLength(2);

    await w.say("mgr", "close my gig");
    expect(last()).toMatch(/Which gig should I close:/);
    await w.say("mgr", "plumber");
    expect(last()).toMatch(/I could not match "plumber" to an open gig\. Which gig should I close:/);
    await w.say("mgr", "the mover one");
    expect(last()).toMatch(/Close your mover gig\?/);
    await w.say("mgr", "yes");
    expect(last()).toMatch(/^Closed gig: mover\./);
    expect(gigs.at(-1)).toMatchObject({ title: "mover", status: "closed" });
    expect(gigs.filter(g => g.title === "bartender").at(-1)).toMatchObject({ status: "active" });
  });

  test("a close text finds the gig in the seat form the service snapshot holds", async () => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "need a mover in Brooklyn $50/hr");
    await w.say("mgr", "yes");
    expect(gigs).toHaveLength(1);
    const snap = careerSeats({ members: w.members, facets: w.facets, intents: w.intents, presence: w.presence, edges: w.edges });
    w.members.splice(0, w.members.length, ...snap.members);
    w.facets.splice(0, w.facets.length, ...snap.facets);
    w.intents.splice(0, w.intents.length, ...snap.intents);
    w.presence.splice(0, w.presence.length, ...snap.presence);
    w.edges.splice(0, w.edges.length, ...snap.edges);
    expect(w.intents.some(i => i.memberId.startsWith("gig:"))).toBe(true);

    await w.say("mgr", "close my mover gig");
    expect(last()).toMatch(/Close your mover gig\?/);
    await w.say("mgr", "yes");
    expect(last()).toMatch(/^Closed gig: mover\./);
    expect(gigs.at(-1)).toMatchObject({ title: "mover", status: "closed" });
  });

  test("the confirmed close works after the poster may no longer open a gig", async () => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "need a mover in Brooklyn $50/hr");
    await w.say("mgr", "yes");
    await w.say("mgr", "close my mover gig");
    expect(last()).toMatch(/Close your mover gig\?/);
    const rec = w.members.find(m => m.id === "mgr") as unknown as { prefs: { categoriesOptIn: string[] } };
    rec.prefs.categoriesOptIn = rec.prefs.categoriesOptIn.filter(c => c !== "professional");
    await w.say("mgr", "yes");
    expect(last()).toMatch(/^Closed gig: mover\./);
    expect(gigs.at(-1)).toMatchObject({ title: "mover", status: "closed" });
  });

  test("a conflicting-unit rate edit asks for the rate instead of keeping the old one", async () => {
    const { w, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "need a mover in Brooklyn, $40/hr");
    expect(last()).toContain("$40 hourly");
    await w.say("mgr", "change the rate to $50/hr-$150/day");
    expect(last()).toContain("What is the pay rate");
  });

  test("a filled text reads back the close with the filled reason", async () => {
    for (const direct of ["I filled my mover gig", "we filled the bartender gig", "we filled it", "I filled it", "Filled the mover gig", "I hired someone for my mover gig", "we hired for the mover gig", "I filled the mover gig. Did you see?"]) {
      expect(isGigCommand(direct), direct).toBe(true);
    }
    for (const indirect of ["I filled the mover gig?", "I filled the mover gig? No, still looking", "we haven't filled the mover gig", "I didn't fill the mover gig", "did we fill the mover gig?", "have we filled it?", "I filled the mover gig, but keep it open", "I filled the mover gig last year"]) {
      expect(isGigCommand(indirect), indirect).toBe(false);
      expect(gigFilledTarget(indirect), indirect).toBeUndefined();
    }
    expect(gigFilledTarget("I filled my mover gig")).toBe("mover gig");
    expect(gigFilledTarget("we filled it")).toBe("");
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "need a mover in Brooklyn $50/hr");
    await w.say("mgr", "yes");
    expect(gigs).toHaveLength(1);
    expect(gigs[0]).toMatchObject({ title: "mover", status: "active" });

    await w.say("mgr", "I filled my mover gig");
    expect(last()).toMatch(/Close your mover gig\?/);
    await w.say("mgr", "yes");
    expect(last()).toMatch(/^Closed gig: mover\./);
    expect(gigs.at(-1)).toMatchObject({ title: "mover", status: "closed", closedReason: "filled" });
  });

  test("an ordinary filled text that names no open gig does not close it", async () => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "need a mover in Brooklyn $50/hr");
    await w.say("mgr", "yes");
    expect(gigs).toHaveLength(1);

    for (const text of ["filled my calendar this week", "filled the form", "I filled the other gig", "I filled the mover gig?"]) {
      await w.say("mgr", text);
      expect(last(), text).not.toMatch(/Close your mover gig\?/);
      expect(gigs.at(-1), text).toMatchObject({ title: "mover", status: "active" });
    }
  });

  test("a close text with no open gig says there is nothing to close", async () => {
    const { w, gigs, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "close my mover gig");
    expect(last()).toBe("You have no open gig posts.");
    expect(gigs).toHaveLength(0);
  });

  test("a gig rate written with a k suffix reads as thousands, like the job and exchange parsers", () => {
    expect(parseGigPosting("need a photographer in Brooklyn $1k-$2k"))
      .toMatchObject({ rateUnit: "fixed", rateMinCents: 100_000, rateMaxCents: 200_000 });
    expect(parseGigPosting("need a photographer in Brooklyn $1.5k fixed"))
      .toMatchObject({ rateUnit: "fixed", rateMinCents: 150_000, rateMaxCents: 150_000 });
    expect(parseGigPosting("need a mover in Brooklyn $2k/day"))
      .toMatchObject({ rateUnit: "daily", rateMinCents: 200_000, rateMaxCents: 200_000 });
    expect(parseGigPosting("need a photographer in Brooklyn $500-$1k"))
      .toMatchObject({ rateUnit: "fixed", rateMinCents: 50_000, rateMaxCents: 100_000 });
    expect(parseGigPosting("need a mover in Brooklyn $50/hr"))
      .toMatchObject({ rateUnit: "hourly", rateMinCents: 5_000, rateMaxCents: 5_000 });
    expect(parseGigPosting("need a photographer in Brooklyn $1,500 fixed"))
      .toMatchObject({ rateUnit: "fixed", rateMinCents: 150_000, rateMaxCents: 150_000 });
  });
});
