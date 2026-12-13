import { expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { Mini } from "./mini.ts";

// forget() scrubs a kept booking's per-member maps and
// lists, but not its nested sub-records that name the forgotten member.
test("forgetting a booked participant scrubs nested sub-records of the kept booking", async () => {
  const planned = ["ana", "ben", "cy", "dee"];
  const world = new Mini(planned.map(id => ({
    id, name: id, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"],
  })), { plans: false, growth: false });
  await world.onboard(...planned);
  const id = world.propose(planned);
  await world.answerProbes(planned);
  const booked = world.net.exportState().opps.find(item => item.id === id)!;
  expect(booked).toMatchObject({ stage: "scheduled", participants: planned });
  expect(booked.meetingAt).toBeGreaterThan(world.clock.now());

  const state = world.net.exportState();
  const opp = state.opps.find(item => item.id === id)!;
  opp.gatheringRepeat = {
    gatheringId: "g1", revision: 1, groupReviewId: "gr1",
    members: ["dee", "ana"], consentVersion: "a".repeat(64),
  };
  opp.workIntro = {
    introId: "wi1", app: "ntwrk", candidateId: "dee", managerId: "ana",
    candidateOptIn: true, managerOptIn: true, channel: "video",
  } as typeof opp.workIntro;
  opp.workIntroPending = {
    kind: "WarmEmail", candidateId: "dee", managerId: "ana",
    subject: "intro", candidateEmail: "dee@example.com",
  };
  opp.review = {
    ...opp.review, queuedAt: world.clock.now(), deadline: world.clock.now() + DAY,
    rerolls: [{ at: world.clock.now(), out: "dee", in: "ana", reviewer: "staff" }],
  };
  opp.seat = { id: "job:posting1", manager: "dee" } as typeof opp.seat;
  world.net.importState(state);

  world.net.forgetMember("dee");

  const kept = world.net.exportState().opps.find(item => item.id === id)!;
  expect(kept.participants).toEqual(["ana", "ben", "cy"]);
  expect(kept.gatheringRepeat).toBeUndefined();
  expect(kept.workIntro).toBeUndefined();
  expect(kept.workIntroPending).toBeUndefined();
  expect(kept.review?.rerolls ?? []).toEqual([]);
  expect(kept.seat).toBeUndefined();
  expect(JSON.stringify(kept)).not.toContain('"dee"');
  expect(JSON.stringify(kept)).not.toContain("dee@example.com");
});

