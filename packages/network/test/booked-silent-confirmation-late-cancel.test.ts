import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { Mini } from "./mini.ts";
import { capitalWiring } from "../src/capital.ts";

// spec/meetingSettlement.md, "Confirmation needs an accepted invitation and a delivered booking":
// a participant confirms when the 48-hour opt-out window expires. That deadline must not depend
// on a tick recording it first: cancelling inside the capital late-cancel cutoff after the
// window expired is a late cancellation after confirming, even with no tick since the deadline.
test("a late cancel after the silent-confirmation deadline, before any tick, records the confirmation first", async () => {
  const wired = capitalWiring();
  const ledgerEvents: string[] = [];
  const sim = new Mini([
    { id: "b1", name: "Bianca Lin", age: 29, area: "SoHo", interests: ["coffee", "books"], quietHours: [23, 7] },
    { id: "b2", name: "Bruno Patel", age: 30, area: "SoHo", interests: ["coffee", "books"], quietHours: [23, 7] },
  ], { app: "friends", city: "nyc", plans: false, growth: false, arrivalBriefs: false,
    onLedger: e => { ledgerEvents.push(`${e.type}:${"member" in e ? e.member : ""}`); return wired.onLedger(e); },
    capital: wired.capital });

  sim.verify("b1", "b2");
  await sim.onboard("b1", "b2");
  const oppId = sim.propose(["b1", "b2"]);
  await sim.answerProbes(["b1", "b2"]);
  const opp = sim.net.opps.get(oppId)!;
  expect(opp.stage).toBe("scheduled");
  const meetingAt = opp.meetingAt!;
  // The booking reached b1 three days before the meeting; b1 never confirmed in words.
  opp.bookedAt = { ...opp.bookedAt, b1: meetingAt - 3 * DAY };
  opp.confirmed = (opp.confirmed ?? []).filter(id => id !== "b1");
  opp.explicit = (opp.explicit ?? []).filter(id => id !== "b1");

  // Two hours before the start (inside the 4-hour late-cancel cutoff) and more than 48 hours
  // after the booking was delivered, with no tick since the opt-out window expired.
  sim.clock.set(meetingAt - 2 * HOUR);
  const mark = ledgerEvents.length;
  await sim.say("b1", "sorry I can't make it");

  expect(ledgerEvents.slice(mark).filter(e => e.startsWith("plan_"))).toEqual(["plan_confirmed:b1", "plan_cancelled:b1"]);
  expect(opp.status.get("b1")).toBe("dropped");
  expect(opp.confirmed).toContain("b1");
  // The capital ledger saw the confirmation, so the late cancellation is recorded as a
  // (first, forgiven) no-show instead of a free unconfirmed decline.
  const misses = wired.ledger.entriesFor({ member: "b1" }, "b1").filter(e => e.category === "no_show");
  expect(misses).toHaveLength(1);
  expect(misses[0]!.provenance.forgiven).toBe(true);
});
