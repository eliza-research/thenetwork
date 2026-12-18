import { expect, test } from "vitest";
import { MINUTE } from "@thenetwork/core";
import { Mini } from "./mini.ts";

async function bookPair() {
  const sim = new Mini([
    { id: "b1", name: "Bianca Lin", age: 29, area: "SoHo", interests: ["coffee", "books"], quietHours: [23, 7] },
    { id: "b2", name: "Bruno Patel", age: 30, area: "SoHo", interests: ["coffee", "books"], quietHours: [23, 7] },
  ], { app: "friendship", city: "nyc", plans: false, growth: false, arrivalBriefs: false });

  sim.verify("b1", "b2");
  await sim.onboard("b1", "b2");
  const oppId = sim.propose(["b1", "b2"]);
  await sim.answerProbes(["b1", "b2"]);
  const opp = sim.net.opps.get(oppId)!;
  expect(opp.stage).toBe("scheduled");
  const meetingAt = opp.meetingAt!;
  return { sim, oppId, meetingAt };
}

test.each([
  ["at exact meeting start", 0],
  ["after meeting start", 30 * MINUTE],
])("booked decline %s does not cancel the started meeting", async (_label, offsetMs) => {
  const { sim, oppId, meetingAt } = await bookPair();
  const mark = sim.mark();

  sim.clock.set(meetingAt + offsetMs);
  await sim.say("b1", "sorry I can't make it");

  const opp = sim.net.opps.get(oppId)!;
  expect(opp.stage).toBe("scheduled");
  expect(opp.status.get("b1")).toBe("yes");
  expect(sim.net.exportState().members.find(m => m.id === "b1")!.awaiting).toBeUndefined();
  const replies = sim.sent.slice(mark).filter(m => m.to === "b1");
  expect(replies.some(m => m.body.includes("heads up"))).toBe(false);
});

test("booked affirmative after meeting start does not send pre-meeting see-you-there ack", async () => {
  const { sim, oppId, meetingAt } = await bookPair();
  const mark = sim.mark();

  sim.clock.set(meetingAt + 30 * MINUTE);
  await sim.say("b1", "yes thanks");

  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");
  expect(sim.net.exportState().members.find(m => m.id === "b1")!.awaiting).toBeUndefined();
  const replies = sim.sent.slice(mark).filter(m => m.to === "b1");
  expect(replies.some(m => m.body.includes("see you there"))).toBe(false);
});

test("booked decline before meeting start still cancels normally", async () => {
  const { sim, oppId, meetingAt } = await bookPair();
  const mark = sim.mark();

  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("b1", "sorry I can't make it");

  const opp = sim.net.opps.get(oppId)!;
  expect(opp.stage).toBe("closed");
  expect(opp.status.get("b1")).toBe("dropped");
  const replies = sim.sent.slice(mark).filter(m => m.to === "b1");
  expect(replies.some(m => m.body.includes("heads up"))).toBe(true);
});
