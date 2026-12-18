import { expect, test } from "vitest";
import { HOUR } from "@thenetwork/core";
import { Mini } from "./mini.ts";

class InviteMini extends Mini {
  override ctx() {
    let invited = 0;
    return {
      ...super.ctx(),
      invite: (_from: string, _name: string) => `inv${++invited}`,
    };
  }
}

test("a deferred growth ask is suppressed when the member runs out of invites, pauses, or has another open question", async () => {
  const w = new InviteMini([
    { id: "a", name: "Alex Cruz", age: 30, area: "Williamsburg", quietHours: [21, 9] },
    { id: "b", name: "Bryn Patel", age: 30, area: "Williamsburg", quietHours: [21, 9] },
    { id: "c", name: "Cade Ortiz", age: 30, area: "Williamsburg", quietHours: [21, 9] },
    { id: "d", name: "Dana Ross", age: 30, area: "Williamsburg", quietHours: [21, 9] },
  ], { app: "friendship", plans: false, growth: true, invitesPerMonth: 1, maxGrowthAsksPerDay: 10, matchingEnabled: true, runHour: 9 });

  await w.onboard("a", "b", "c", "d");
  for (const id of ["a", "b", "c", "d"]) {
    await w.say(id, "Looking forward to meeting people.");
    await w.say(id, "I mostly climb and hike on weekends.");
  }

  const triggerAt = Date.UTC(2026, 9, 17, 13, 30);
  for (const id of ["a", "b", "c", "d"]) w.members.find(m => m.id === id)!.prefs.quietHours = [8, 12];
  w.clock.set(triggerAt);
  await w.net.tick(w.clock.now());

  const growthSent = (id: string) => w.sent.filter(m => m.to === id && m.meta.type === "growth_ask");
  expect(["a", "b", "c", "d"].map(id => growthSent(id).length)).toEqual([0, 0, 0, 0]);
  expect(w.net.exportState().deferred.filter(d => d.kind === "growth").map(d => d.memberId).sort()).toEqual(["a", "b", "c", "d"]);

  w.clock.advance(HOUR);
  await w.say("a", "Can I invite my friend Sam?");
  await w.say("b", "Thanks!");
  w.members.find(m => m.id === "b")!.state = "paused";
  const state = w.net.exportState();
  state.members.find(m => m.id === "c")!.awaiting = { kind: "checkin", at: w.clock.now() };
  w.net.importState(state);

  w.restart();
  for (const id of ["a", "b", "c", "d"]) w.members.find(m => m.id === id)!.prefs.quietHours = [21, 9];
  await w.run(12 * HOUR);

  expect({
    a: growthSent("a").length,
    b: growthSent("b").length,
    c: growthSent("c").length,
    cAwaiting: w.net.memberList().find(m => m.id === "c")?.awaiting?.kind,
    d: growthSent("d").length,
    deferredGrowth: w.net.exportState().deferred.filter(d => d.kind === "growth").length,
  }).toEqual({
    a: 0,
    b: 0,
    c: 0,
    cAwaiting: "checkin",
    d: 1,
    deferredGrowth: 0,
  });
});
