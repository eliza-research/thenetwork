import { DAY, MINUTE, type ReliabilityEvidence } from "@thenetwork/core";
import { Mini } from "./mini.ts";
import { describe, expect, test } from "vitest";
import { corroboratedReliabilityNoShow, recordReliabilityChange } from "../src/member-reliability.ts";

async function provisionalWorld() {
  let projected: ReliabilityEvidence = { noShows: 0, completedSinceLastNoShow: 0 };
  const world = new Mini([
    { id: "a", name: "Ana Diaz", age: 30 },
    { id: "b", name: "Ben Ito", age: 30 },
  ], {
    arrivalBriefs: true,
    onReliabilityChange: change => {
      if (change.memberId === "b") projected = recordReliabilityChange(projected, change.kind);
      return true;
    },
  });
  await world.onboard("a", "b");
  const booking = world.propose(["a", "b"]);
  await world.answerProbes(["a", "b"]);
  const meeting = world.net.opps.get(booking)!.meetingAt!;
  world.clock.set(meeting + 5 * MINUTE);
  await world.say("a", "I am here!");
  world.clock.set(meeting + 50 * MINUTE);
  await world.net.tick(world.clock.now());
  const member = world.net.exportState().members.find(m => m.id === "b")!;
  expect(member).toMatchObject({ provisionalNoShow: true, strikes: 2 });
  expect(projected).toMatchObject({ provisionalNoShow: true, strikes: 2 });
  const current = () => world.net.exportState().members.find(m => m.id === "b");
  return { world, meeting, current, projected: () => projected };
}

describe("provisional no-show settlement without a finding", () => {
  test("no corroborating feedback reverses the provisional charge at settlement", async () => {
    const { world, meeting, current, projected } = await provisionalWorld();
    world.clock.set(meeting + 5 * DAY);
    await world.net.tick(world.clock.now());
    expect(current()).toMatchObject({ provisionalNoShow: false, strikes: 0, noShows: 0 });
    expect(projected()).toMatchObject({ provisionalNoShow: false, strikes: 0, noShows: 0 });
  });

  test("corroborated absence still confirms the provisional charge", async () => {
    const { world, meeting, current, projected } = await provisionalWorld();
    world.clock.set(meeting + DAY);
    await world.net.tick(world.clock.now());
    await world.say("a", "Ben didn't show up.");
    world.clock.set(meeting + 5 * DAY);
    await world.net.tick(world.clock.now());
    expect(current()).toMatchObject({ provisionalNoShow: false, strikes: 2, noShows: 1 });
    expect(projected()).toMatchObject({ provisionalNoShow: false, strikes: 2, noShows: 1 });
  });
});

describe("corroborated reliability no-show guard", () => {
  const silent = { reportedMissingIdentified: true, receivedFeedbackPrompt: true, hasFeedback: false };
  test("a reliability flag without corroboration does not confirm", () => {
    const futureFinding = { mark: "NoFinding", reliabilityNoShow: true };
    expect(corroboratedReliabilityNoShow(futureFinding, { ...silent, reportedMissingIdentified: false })).toBe(false);
    expect(corroboratedReliabilityNoShow(futureFinding, { ...silent, receivedFeedbackPrompt: false })).toBe(false);
    expect(corroboratedReliabilityNoShow(futureFinding, { ...silent, hasFeedback: true })).toBe(false);
    expect(corroboratedReliabilityNoShow({ mark: "Attended", reliabilityNoShow: true }, silent)).toBe(false);
    expect(corroboratedReliabilityNoShow({ mark: "Ghosted", reliabilityNoShow: false }, silent)).toBe(false);
  });
  test("identified missing report plus timely prompt plus silence confirms", () => {
    expect(corroboratedReliabilityNoShow({ mark: "Ghosted", reliabilityNoShow: true }, silent)).toBe(true);
    expect(corroboratedReliabilityNoShow({ mark: "NoFinding", reliabilityNoShow: true }, silent)).toBe(true);
  });
});
