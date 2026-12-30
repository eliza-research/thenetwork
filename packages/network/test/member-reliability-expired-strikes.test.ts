import { describe, expect, test } from "vitest";
import { DAY, HOUR, type ReliabilityEvidence } from "@thenetwork/core";
import { recordReliabilityChange } from "../src/member-reliability.ts";
import { Mini } from "./mini.ts";

const clean: ReliabilityEvidence = { noShows: 0, completedSinceLastNoShow: 0 };

async function cancelAfterExpiredHistory(history: boolean) {
  let projected: ReliabilityEvidence = clean;
  class Projected extends Mini {
    override ctx() {
      const base = super.ctx();
      return { ...base, snapshot: () => ({ ...base.snapshot(), reliability: { a: projected } }) };
    }
  }
  const pair = ["a", "b"];
  let w!: Mini;
  w = new Projected(pair.map(id => ({
    id, name: `${id.toUpperCase()}nton Q`, age: 30, area: "Greenpoint", quietHours: [22, 8] as [number, number], interests: ["climbing", "hiking"],
    skills: ["belaying"], wants: [{ objective: "find climbing partners", category: "hobby" as const }],
  })), {
    plans: false,
    onReliabilityChange: c => { if (c.memberId === "a") projected = recordReliabilityChange(projected, c.kind, w.clock.now()); return true; },
  });
  await w.onboard(...pair);
  const id = w.propose(pair);
  await w.answerProbes(pair);
  const state = w.net.exportState();
  const opp = state.opps.find(item => item.id === id)!;
  expect(opp.stage).toBe("scheduled");
  const member = state.members.find(item => item.id === "a")! as typeof state.members[number] & { reliabilityProjected?: boolean };
  if (history) {
    const old = w.clock.now() - 200 * DAY;
    projected = recordReliabilityChange(recordReliabilityChange(clean, "late_cancel_4h", old - DAY), "late_cancel_4h", old);
    Object.assign(member, { strikes: 4, lateCancels4h: 2, lastStrikeAt: old });
  }
  member.reliabilityProjected = true;
  w.net.importState(state);
  w.clock.set(opp.meetingAt! - 12 * HOUR);
  const before = w.net.reliabilityStatus("a")!;
  await w.say("a", "I can't make it anymore");
  const after = w.net.reliabilityStatus("a")!;
  return { before: before.effectiveStrikes, after: after.effectiveStrikes, tier: after.tier };
}

describe("expired reliability strikes through ConsentNetwork", () => {
  test("control: no history, one late cancellation is one strike", async () => {
    expect(await cancelAfterExpiredHistory(false)).toEqual({ before: 0, after: 1, tier: "RelOk" });
  });

  test("two cancellations 200 days ago do not return with a new late cancellation", async () => {
    expect(await cancelAfterExpiredHistory(true)).toEqual({ before: 0, after: 1, tier: "RelOk" });
  });

  test("a stale in-memory no-show count does not override a materialized stored ledger", async () => {
    let projected: ReliabilityEvidence = clean;
    class Projected extends Mini {
      override ctx() {
        const base = super.ctx();
        return { ...base, snapshot: () => ({ ...base.snapshot(), reliability: { a: projected } }) };
      }
    }
    const pair = ["a", "b"];
    const w = new Projected(pair.map(id => ({
      id, name: `${id.toUpperCase()}nton Q`, age: 30, area: "Greenpoint", quietHours: [22, 8] as [number, number], interests: ["climbing", "hiking"],
      skills: ["belaying"], wants: [{ objective: "find climbing partners", category: "hobby" as const }],
    })), { plans: false });
    await w.onboard(...pair);
    const state = w.net.exportState();
    const member = state.members.find(item => item.id === "a")! as typeof state.members[number] & { reliabilityProjected?: boolean };
    const old = w.clock.now() - 200 * DAY;
    Object.assign(member, { noShows: 2, strikes: 5, lastStrikeAt: old });
    member.reliabilityProjected = true;
    projected = {
      noShows: 0, completedSinceLastNoShow: 0, strikes: 1, lateCancels24h: 1,
      lastStrikeAt: w.clock.now(), updatedAt: w.clock.now(),
    };
    w.net.importState(state);
    const status = w.net.reliabilityStatus("a")!;
    expect(status.effectiveStrikes).toBe(1);
    expect(status.tier).toBe("RelOk");
  });
});
