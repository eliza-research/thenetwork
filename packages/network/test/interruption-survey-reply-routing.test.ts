import { expect, test } from "vitest";
import { DAY, HOUR, MINUTE } from "@thenetwork/core";
import { interruptionFeedbackCode, interruptionFeedbackKey } from "../src/interruption-feedback.ts";
import { localBookingStart, rescheduleMemberRef, rescheduleOfferKey } from "../src/rescheduling.ts";
import { Mini } from "./mini.ts";

async function bookWithSurvey(opts: {
  surveySentOffsetMs: number;
  deliverSurvey: boolean;
  deliverReschedule?: boolean;
  rescheduleOfferOffsetMs?: number;
}) {
  const sim = new Mini([
    { id: "r1", name: "Rachel Cho", age: 30, area: "SoHo", interests: ["coffee", "books"], quietHours: [23, 7] },
    { id: "r2", name: "Roman Diaz", age: 31, area: "SoHo", interests: ["coffee", "books"], quietHours: [23, 7] },
  ], { app: "friends", city: "nyc", plans: false, growth: false, arrivalBriefs: false });

  sim.verify("r1", "r2");
  await sim.onboard("r1", "r2");
  const oppId = sim.propose(["r1", "r2"]);
  await sim.answerProbes(["r1", "r2"]);
  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");

  const receipts = new Map<string, { kind: "accepted"; at: number } | { kind: "not_sent" }>();
  const baseCtx = sim.ctx();
  sim.net.init({
    ...baseCtx,
    initialInviteReceipt: key => receipts.get(key),
  });

  const originalAt = sim.net.opps.get(oppId)!.meetingAt!;
  const proposedAt = originalAt + DAY;
  await sim.say("r1", `RESCHEDULE ${localBookingStart(originalAt)} TO ${localBookingStart(proposedAt)}`);
  await sim.run(HOUR);
  const draft = sim.net.opps.get(oppId)!.reschedule!;
  expect(draft.offered).toContain("r2");
  receipts.set(rescheduleOfferKey(draft, "r1"), { kind: "accepted", at: sim.clock.now() });
  sim.clock.advance(MINUTE);
  await sim.say("r1", `RESCHEDULE YES ${rescheduleMemberRef(draft, "r1")}`);
  expect(sim.net.opps.get(oppId)!.reschedule?.accepted).toEqual(["r1"]);

  const now = sim.clock.now();
  const surveySentAt = now - opts.surveySentOffsetMs;
  const offerDeliveredAt = now - (opts.rescheduleOfferOffsetMs ?? 0);
  const state = sim.net.exportState();
  const r2 = state.members.find(m => m.id === "r2")!;
  r2.interruptionSurvey = { opportunityId: oppId, answeredAt: surveySentAt - HOUR, sentAt: surveySentAt };
  delete r2.awaiting;
  sim.net.importState(state);

  if (opts.deliverSurvey) {
    receipts.set(interruptionFeedbackKey("friends", "r2", oppId), { kind: "accepted", at: surveySentAt });
  }
  if (opts.deliverReschedule !== false) {
    receipts.set(rescheduleOfferKey(draft, "r2"), { kind: "accepted", at: offerDeliveredAt });
  }
  sim.clock.advance(MINUTE);
  return { sim, oppId, originalAt, proposedAt, receipts, surveySentAt };
}

test("expired interruption survey does not swallow a bare YES vote for an open reschedule offer", async () => {
  const { sim, oppId, proposedAt } = await bookWithSurvey({
    surveySentOffsetMs: 49 * HOUR,
    deliverSurvey: true,
  });

  await sim.say("r2", "YES");

  const opp = sim.net.opps.get(oppId)!;
  expect(opp.meetingAt).toBe(proposedAt);
  expect(opp.reschedule).toBeUndefined();
  expect(sim.log("interruption_feedback")).toEqual([]);
});

test("undelivered interruption survey does not swallow a bare YES vote for an open reschedule offer", async () => {
  const { sim, oppId, proposedAt } = await bookWithSurvey({
    surveySentOffsetMs: 10 * MINUTE,
    deliverSurvey: false,
  });

  await sim.say("r2", "YES");

  const opp = sim.net.opps.get(oppId)!;
  expect(opp.meetingAt).toBe(proposedAt);
  expect(opp.reschedule).toBeUndefined();
  expect(sim.log("interruption_feedback")).toEqual([]);
});

test("older interruption survey yields bare YES to a newer delivered reschedule offer", async () => {
  const { sim, oppId, proposedAt } = await bookWithSurvey({
    surveySentOffsetMs: 10 * MINUTE,
    deliverSurvey: true,
  });

  const mark = sim.mark();
  await sim.say("r2", "YES");

  const opp = sim.net.opps.get(oppId)!;
  expect(opp.meetingAt).toBe(proposedAt);
  expect(opp.reschedule).toBeUndefined();
  expect(sim.log("interruption_feedback")).toEqual([]);
  expect(sim.to("r2", mark).some(m => m.body === "Thanks for the feedback.")).toBe(false);
  expect(sim.net.exportState().members.find(m => m.id === "r2")?.interruptionSurvey).toBeDefined();
});

test("newer delivered interruption survey takes bare YES over an older reschedule offer", async () => {
  const { sim, oppId, originalAt } = await bookWithSurvey({
    surveySentOffsetMs: 10 * MINUTE,
    rescheduleOfferOffsetMs: 2 * HOUR,
    deliverSurvey: true,
    deliverReschedule: true,
  });

  const mark = sim.mark();
  await sim.say("r2", "YES");

  const opp = sim.net.opps.get(oppId)!;
  expect(opp.meetingAt).toBe(originalAt);
  expect(opp.reschedule).toBeDefined();
  expect(sim.log("interruption_feedback").map(l => l.detail.worthwhile)).toEqual([true]);
  expect(sim.to("r2", mark).some(m => m.body === "Thanks for the feedback.")).toBe(true);
  expect(sim.net.exportState().members.find(m => m.id === "r2")?.interruptionSurvey).toBeUndefined();
});

test.each([
  [" OOPS, YEP! ", [true]],
  ["oops. NOPE", [false]],
  ["oops, yes please!", [true]],
  ["oops, yes please!!", [true]],
  ["oops,\nyes", [true]],
  ["oops, \"yes\"", []],
  ["oops, ", []],
])("oops-headed direct reply variants: %j", async (body, expected) => {
  const { sim } = await bookWithSurvey({
    surveySentOffsetMs: 10 * MINUTE,
    rescheduleOfferOffsetMs: 2 * HOUR,
    deliverSurvey: true,
    deliverReschedule: true,
  });
  await sim.say("r2", body);
  expect(sim.log("interruption_feedback").map(l => l.detail.worthwhile)).toEqual(expected);
});

test("current delivered interruption survey accepts an oops-headed plain YES reply", async () => {
  const { sim } = await bookWithSurvey({
    surveySentOffsetMs: 10 * MINUTE,
    rescheduleOfferOffsetMs: 2 * HOUR,
    deliverSurvey: true,
    deliverReschedule: true,
  });

  const mark = sim.mark();
  await sim.say("r2", "oops, yes");

  expect(sim.log("interruption_feedback").map(l => l.detail.worthwhile)).toEqual([true]);
  expect(sim.to("r2", mark).some(m => m.body === "Thanks for the feedback.")).toBe(true);
  expect(sim.net.exportState().members.find(m => m.id === "r2")?.interruptionSurvey).toBeUndefined();
});

test("current delivered interruption survey accepts an oops-headed plain NO reply", async () => {
  const { sim } = await bookWithSurvey({
    surveySentOffsetMs: 10 * MINUTE,
    rescheduleOfferOffsetMs: 2 * HOUR,
    deliverSurvey: true,
    deliverReschedule: true,
  });

  const mark = sim.mark();
  await sim.say("r2", "oops, no");

  expect(sim.log("interruption_feedback").map(l => l.detail.worthwhile)).toEqual([false]);
  expect(sim.to("r2", mark).some(m => m.body === "Thanks for the feedback.")).toBe(true);
  expect(sim.net.exportState().members.find(m => m.id === "r2")?.interruptionSurvey).toBeUndefined();
});

test("current delivered interruption survey accepts an oops-headed plain YES PLEASE reply", async () => {
  const { sim } = await bookWithSurvey({
    surveySentOffsetMs: 10 * MINUTE,
    rescheduleOfferOffsetMs: 2 * HOUR,
    deliverSurvey: true,
    deliverReschedule: true,
  });

  const mark = sim.mark();
  await sim.say("r2", "oops, yes please");

  expect(sim.log("interruption_feedback").map(l => l.detail.worthwhile)).toEqual([true]);
  expect(sim.to("r2", mark).some(m => m.body === "Thanks for the feedback.")).toBe(true);
  expect(sim.net.exportState().members.find(m => m.id === "r2")?.interruptionSurvey).toBeUndefined();
});

test("current delivered interruption survey rejects non-direct oops-headed replies", async () => {
  for (const body of ["oops, maybe", "oops, tell them yes", "oops, if it was worth it, yes"]) {
    const { sim } = await bookWithSurvey({
      surveySentOffsetMs: 10 * MINUTE,
      rescheduleOfferOffsetMs: 2 * HOUR,
      deliverSurvey: true,
      deliverReschedule: true,
    });

    const mark = sim.mark();
    await sim.say("r2", body);

    expect(sim.log("interruption_feedback")).toEqual([]);
    expect(sim.to("r2", mark).some(m => m.body === "Thanks for the feedback.")).toBe(false);
    expect(sim.net.exportState().members.find(m => m.id === "r2")?.interruptionSurvey).toBeDefined();
  }
});

test("expired or undelivered survey without an open offer rejects bare YES and explicit WORTH YES", async () => {
  for (const scenario of [
    { surveySentOffsetMs: 49 * HOUR, deliverSurvey: true },
    { surveySentOffsetMs: 10 * MINUTE, deliverSurvey: false },
  ]) {
    const { sim, oppId } = await bookWithSurvey({
      ...scenario,
      deliverReschedule: false,
    });
    const code = interruptionFeedbackCode("friends", "r2", oppId);

    const bareMark = sim.mark();
    await sim.say("r2", "YES");
    expect(sim.log("interruption_feedback")).toEqual([]);
    expect(sim.to("r2", bareMark).some(m => m.body === "Thanks for the feedback.")).toBe(false);

    const explicitMark = sim.mark();
    await sim.say("r2", `WORTH YES FRIENDS ${code}`);
    expect(sim.log("interruption_feedback")).toEqual([]);
    expect(sim.to("r2", explicitMark).some(m => m.body === "Thanks for the feedback.")).toBe(false);
    expect(sim.net.exportState().members.find(m => m.id === "r2")?.interruptionSurvey).toBeDefined();
  }
});

test("current delivered interruption survey takes bare YES when two reschedule offers are open", async () => {
  const { sim, oppId, receipts } = await bookWithSurvey({
    surveySentOffsetMs: 10 * MINUTE,
    deliverSurvey: true,
    deliverReschedule: true,
  });

  const state = sim.net.exportState();
  const baseOpp = state.opps.find(o => o.id === oppId)!;
  const secondOpp = structuredClone(baseOpp);
  secondOpp.id = `${oppId}-second`;
  secondOpp.reschedule!.ref = `${baseOpp.reschedule!.ref}-second`;
  state.opps.push(secondOpp);
  sim.net.importState(state);
  receipts.set(rescheduleOfferKey(secondOpp.reschedule!, "r2"), { kind: "accepted", at: sim.clock.now() });

  const mark = sim.mark();
  await sim.say("r2", "YES");

  expect(sim.log("interruption_feedback").map(l => l.detail.worthwhile)).toEqual([true]);
  expect(sim.to("r2", mark).some(m => m.body === "Thanks for the feedback.")).toBe(true);
  expect(sim.net.exportState().members.find(m => m.id === "r2")?.interruptionSurvey).toBeUndefined();
});

test("current delivered interruption survey still accepts bare YES when no reschedule offer is open and checks signedReceivedAt", async () => {
  const { sim, surveySentAt } = await bookWithSurvey({
    surveySentOffsetMs: 10 * MINUTE,
    deliverSurvey: true,
    deliverReschedule: false,
  });

  await sim.net.onInbound({
    id: "survey-before-receipt",
    memberId: "r2",
    body: "YES",
    ts: sim.clock.now(),
    signedReceivedAt: surveySentAt - MINUTE,
    channel: "sms",
  });
  expect(sim.log("interruption_feedback")).toEqual([]);

  const mark = sim.mark();
  await sim.net.onInbound({
    id: "survey-after-receipt",
    memberId: "r2",
    body: "YES",
    ts: sim.clock.now(),
    signedReceivedAt: surveySentAt + MINUTE,
    channel: "sms",
  });
  expect(sim.log("interruption_feedback").map(l => l.detail.worthwhile)).toEqual([true]);
  expect(sim.to("r2", mark).some(m => m.body === "Thanks for the feedback.")).toBe(true);
  expect(sim.net.exportState().members.find(m => m.id === "r2")?.interruptionSurvey).toBeUndefined();
});
