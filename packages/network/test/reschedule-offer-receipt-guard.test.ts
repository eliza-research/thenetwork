import { expect, test } from "vitest";
import { DAY, HOUR, MINUTE } from "@thenetwork/core";
import { localBookingStart, rescheduleOfferKey } from "../src/rescheduling.ts";
import { Mini } from "./mini.ts";

async function bookWithReceipts() {
  const sim = new Mini([
    { id: "r1", name: "Rachel Cho", age: 30, area: "SoHo", interests: ["coffee", "books"], quietHours: [23, 7] },
    { id: "r2", name: "Roman Diaz", age: 31, area: "SoHo", interests: ["coffee", "books"], quietHours: [23, 7] },
  ], { app: "friendship", city: "nyc", plans: false, growth: false, arrivalBriefs: false });

  sim.verify("r1", "r2");
  await sim.onboard("r1", "r2");
  const oppId = sim.propose(["r1", "r2"]);
  await sim.answerProbes(["r1", "r2"]);
  const opp = sim.net.opps.get(oppId)!;
  expect(opp.stage).toBe("scheduled");

  const receipts = new Map<string, { kind: "accepted"; at: number } | { kind: "not_sent" }>();
  const baseCtx = sim.ctx();
  sim.net.init({
    ...baseCtx,
    initialInviteReceipt: key => receipts.get(key),
  });
  return { sim, oppId, receipts };
}

test("undelivered reschedule offer does not hijack recipient's natural booking cancellation", async () => {
  const { sim, oppId } = await bookWithReceipts();
  const originalAt = sim.net.opps.get(oppId)!.meetingAt!;
  const proposedAt = originalAt + DAY;

  await sim.say("r1", `RESCHEDULE ${localBookingStart(originalAt)} TO ${localBookingStart(proposedAt)}`);
  await sim.run(HOUR);
  const draft = sim.net.opps.get(oppId)!.reschedule!;
  expect(draft.offered).toContain("r2");

  const mark = sim.mark();
  await sim.say("r2", "can't make it");

  const opp = sim.net.opps.get(oppId)!;
  expect(opp.stage).toBe("closed");
  expect(opp.status.get("r2")).toBe("dropped");
  const replies = sim.sent.slice(mark).filter(m => m.to === "r2");
  expect(replies.some(m => m.body.includes("couldn't apply that time change"))).toBe(false);
});

test("delivered reschedule offer still accepts recipient's natural decline and keeps the booking", async () => {
  const { sim, oppId, receipts } = await bookWithReceipts();
  const originalAt = sim.net.opps.get(oppId)!.meetingAt!;
  const proposedAt = originalAt + DAY;

  await sim.say("r1", `RESCHEDULE ${localBookingStart(originalAt)} TO ${localBookingStart(proposedAt)}`);
  await sim.run(HOUR);
  const draft = sim.net.opps.get(oppId)!.reschedule!;
  receipts.set(rescheduleOfferKey(draft, "r2"), { kind: "accepted", at: sim.clock.now() });
  sim.clock.advance(MINUTE);

  await sim.say("r2", "no");

  const opp = sim.net.opps.get(oppId)!;
  expect(opp.stage).toBe("scheduled");
  expect(opp.reschedule).toBeUndefined();
});
