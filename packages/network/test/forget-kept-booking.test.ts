import { expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { Mini } from "./mini.ts";

// spec/accountPrivacy.md, "A leave records app consent before cleanup"
// spec/meetingReschedule.md, "Only independent answers to the current offer can change the booking"
test("forgetting a booked participant scrubs every field of the kept booking", async () => {
  const planned = ["ana", "ben", "cy", "dee"];
  const remaining = planned.slice(0, 3);
  const world = new Mini(planned.map(id => ({
    id, name: id, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"],
  })), { plans: false, growth: false });
  await world.onboard(...planned);
  const id = world.propose(planned);
  await world.answerProbes(planned);
  const booked = world.net.exportState().opps.find(item => item.id === id)!;
  expect(booked).toMatchObject({ stage: "scheduled", participants: planned });
  expect(booked.bookedTold).toEqual(expect.arrayContaining(remaining));
  expect(booked.meetingAt).toBeGreaterThan(world.clock.now());

  const state = world.net.exportState();
  const opp = state.opps.find(item => item.id === id)!;
  opp.via = "dee";
  opp.cofounderIntents = { ana: "intent-ana", dee: "intent-dee" };
  opp.askedAgain = ["dee", "ana"];
  opp.reschedule = {
    ref: "fixture", revision: opp.scheduleRevision ?? 0,
    originalAt: opp.meetingAt!, proposedAt: opp.meetingAt! + DAY,
    expiresAt: world.clock.now() + DAY,
    roster: planned, offered: planned, accepted: ["dee"],
    deliveredAt: { dee: world.clock.now() },
  };
  world.net.importState(state);

  world.net.forgetMember("dee");

  const kept = world.net.exportState().opps.find(item => item.id === id)!;
  expect(kept).toMatchObject({ stage: "scheduled", participants: remaining });
  expect(kept.via).toBeUndefined();
  expect(kept.cofounderIntents).toEqual({ ana: "intent-ana" });
  expect(kept.askedAgain).toEqual(["ana"]);
  expect(kept.reschedule).toBeUndefined();
  expect(JSON.stringify(kept)).not.toContain('"dee"');
});
