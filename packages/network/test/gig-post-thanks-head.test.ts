import { describe, expect, test } from "vitest";
import { isGigCommand } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

const person = (id: string, name: string) => ({
  id, name, age: 30, area: "Greenpoint", interests: ["climbing"], skills: ["belaying"],
  wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }],
});

describe("gig post thanks head", () => {
  test("a thanks-headed gig post text is a gig post command", async () => {
    for (const direct of [
      "thanks, post a new gig",
      "thx, post a new gig",
      "ty, post a new gig",
      "thank you, post a new gig",
      "thanks so much, create a gig",
      "thank you very much, post a gig for a photographer",
      "thanks a lot, need a mover in Brooklyn $50/hr",
      "Thanks, could you please post a new gig",
    ]) {
      expect(isGigCommand(direct), direct).toBe(true);
    }
    const w = new Mini([person("mgr", "Morgan Lee")], { plans: false, hooks: { postings: true } });
    await w.onboard("mgr");
    await w.say("mgr", "thanks, post a new gig");
    expect(w.to("mgr").at(-1)?.body ?? "").toMatch(/share the gig title\/task/);
  });

  test("phrases that are not a direct gig post stay unread", () => {
    for (const indirect of [
      "thanks for posting a gig",
      "thanks, don't post a new gig",
      "she said thanks, post a new gig",
      "no thanks, post a new gig",
      "thanks, post a new gig?",
      "thanks, how do I post a new gig",
      "Thanks, could you please post a new gig?",
    ]) {
      expect(isGigCommand(indirect), indirect).toBe(false);
    }
  });
});
