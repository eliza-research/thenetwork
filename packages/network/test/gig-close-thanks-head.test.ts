import { describe, expect, test } from "vitest";
import { gigFacts, isGigCommand, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

const person = (id: string, name: string) => ({
  id, name, age: 30, area: "Greenpoint", interests: ["climbing"], skills: ["belaying"],
  wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }],
});

describe("gig close thanks head", () => {
  test("a thanks-headed gig close text reads the gig back and the yes closes it", async () => {
    for (const direct of [
      "thanks, close my mover gig",
      "thx, close my mover gig",
      "ty, take down the bartender gig",
      "thank you, cancel my gig",
      "thanks so much, delete my mover gig",
      "thank you very much, remove our mover gig posting",
      "thanks a lot, close the mover gig",
      "Thanks, could you please close my mover gig",
      "close my mover gig, thx",
      "close my mover gig, ty",
      "close my mover gig thanks so much",
    ]) {
      expect(isGigCommand(direct), direct).toBe(true);
    }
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
    await w.onboard("mgr");
    await w.say("mgr", "need a mover in Brooklyn $50/hr");
    await w.say("mgr", "yes");
    expect(gigs).toHaveLength(1);
    await w.say("mgr", "thanks, close my mover gig");
    expect(last()).toMatch(/Close your mover gig\?/);
    await w.say("mgr", "yes");
    expect(last()).toMatch(/^Closed gig: mover\./);
    expect(gigs.at(-1)).toMatchObject({ title: "mover", status: "closed" });
  });

  test("phrases that are not a direct gig close stay unread", () => {
    for (const indirect of [
      "thanks for closing my mover gig",
      "thanks, don't close my mover gig",
      "she said thanks, close my mover gig",
      "no thanks, close my mover gig",
      "thanks, close my mover gig?",
      "thanks, close my mover gig tomorrow",
      "thanks, close my mover gig, don't close it yet",
      "thanks, how do I close my mover gig",
      "Thanks, could you please close my mover gig?",
    ]) {
      expect(isGigCommand(indirect), indirect).toBe(false);
    }
  });
});
