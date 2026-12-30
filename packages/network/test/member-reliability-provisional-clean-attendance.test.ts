import { DAY, HOUR, MINUTE, type ReliabilityEvidence } from "@thenetwork/core";
import { Mini } from "./mini.ts";
import { describe, expect, test } from "vitest";
import { recordReliabilityChange, reliabilityTierOf } from "../src/member-reliability.ts";

function provisionalThenClean() {
  let evidence = recordReliabilityChange(
    { noShows: 0, completedSinceLastNoShow: 0 },
    "provisional_no_show",
  );
  for (let i = 0; i < 10; i += 1) {
    evidence = recordReliabilityChange(evidence, "clean_attendance");
  }
  return evidence;
}

describe("provisional no-show across clean attendance", () => {
  test("clean attendance does not clear an unsettled provisional flag", () => {
    const evidence = provisionalThenClean();
    expect(evidence.provisionalNoShow).toBe(true);
    expect(evidence.completedSinceLastNoShow).toBe(10);
  });

  test("confirming after clean attendance does not charge the no-show twice", () => {
    const confirmed = recordReliabilityChange(provisionalThenClean(), "confirmed_no_show");
    expect(confirmed.noShows).toBe(1);
    expect(confirmed.strikes).toBe(2);
    expect(confirmed.provisionalNoShow).toBe(false);
  });

  test("confirming a provisional keeps clean attendances earned after the charge", () => {
    let evidence = recordReliabilityChange(
      { noShows: 1, completedSinceLastNoShow: 0, strikes: 2 },
      "provisional_no_show",
    );
    evidence = recordReliabilityChange(evidence, "clean_attendance");
    evidence = recordReliabilityChange(evidence, "clean_attendance");
    expect(reliabilityTierOf(evidence)).toBe("RelConfirmRequired");
    const confirmed = recordReliabilityChange(evidence, "confirmed_no_show");
    expect(confirmed.completedSinceLastNoShow).toBe(2);
    expect(reliabilityTierOf(confirmed)).toBe("RelConfirmRequired");
  });

  test("direct confirmation still resets clean attendances from before the no-show", () => {
    const confirmed = recordReliabilityChange(
      { noShows: 1, completedSinceLastNoShow: 6, strikes: 2 },
      "confirmed_no_show",
    );
    expect(confirmed.completedSinceLastNoShow).toBe(0);
  });

  test("reversing after clean attendance still removes the provisional charge", () => {
    const reversed = recordReliabilityChange(
      provisionalThenClean(),
      "reverse_provisional_no_show",
    );
    expect(reversed.strikes).toBe(0);
    expect(reversed.provisionalNoShow).toBe(false);
  });
});

async function provisionalThenCleans(cleans: number) {
  let projected: ReliabilityEvidence = { noShows: 1, completedSinceLastNoShow: 0, strikes: 2 };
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
  const seeded = world.net.exportState();
  const prior = seeded.members.find(m => m.id === "b")!;
  prior.noShows = 1;
  prior.strikes = 2;
  world.net.importState(seeded);
  const booking = world.propose(["a", "b"]);
  await world.answerProbes(["a", "b"]);
  const meeting = world.net.opps.get(booking)!.meetingAt!;
  world.clock.set(meeting + 5 * MINUTE);
  await world.say("a", "I am here!");
  world.clock.set(meeting + 50 * MINUTE);
  await world.net.tick(world.clock.now());
  const local = () => world.net.exportState().members.find(m => m.id === "b")!;
  expect(local()).toMatchObject({ noShows: 1, strikes: 5, completedSinceNoShow: 0, provisionalNoShow: true });
  expect(projected).toMatchObject({ noShows: 1, strikes: 5, completedSinceLastNoShow: 0, provisionalNoShow: true });
  const saved = world.net.exportState();
  saved.members.find(m => m.id === "b")!.completedSinceNoShow = cleans;
  for (let i = 0; i < cleans; i += 1) projected = recordReliabilityChange(projected, "clean_attendance");
  world.net.importState(saved);
  const localTier = () => {
    const member = local();
    return reliabilityTierOf({
      noShows: member.noShows, completedSinceLastNoShow: member.completedSinceNoShow,
      strikes: member.strikes, provisionalNoShow: member.provisionalNoShow,
    });
  };
  expect(localTier()).toBe("RelConfirmRequired");
  expect(reliabilityTierOf(projected)).toBe("RelConfirmRequired");
  return { world, meeting, local, localTier, projected: () => projected };
}

function expectConfirmed(
  state: Awaited<ReturnType<typeof provisionalThenCleans>>,
  cleans: number,
) {
  expect(state.local()).toMatchObject({
    noShows: 2, strikes: 5, completedSinceNoShow: cleans, provisionalNoShow: false,
  });
  expect(state.projected()).toMatchObject({
    noShows: 2, strikes: 5, completedSinceLastNoShow: cleans, provisionalNoShow: false,
  });
  expect(state.localTier()).toBe("RelConfirmRequired");
  expect(reliabilityTierOf(state.projected())).toBe("RelConfirmRequired");
}

describe("provisional confirmation through each settlement path", () => {
  test.each([2, 4])(
    "self-reported confirmation keeps %i clean attendances earned after the provisional charge",
    async cleans => {
      const state = await provisionalThenCleans(cleans);
      state.world.clock.set(state.meeting + 24 * HOUR);
      await state.world.net.tick(state.world.clock.now());
      await state.world.say("a", "It was great meeting Ben!");
      await state.world.say("b", "I couldn't make it.");
      expectConfirmed(state, cleans);
    },
  );

  test.each([2, 4])(
    "settlement confirmation keeps %i clean attendances earned after the provisional charge",
    async cleans => {
      const state = await provisionalThenCleans(cleans);
      state.world.clock.set(state.meeting + 24 * HOUR);
      await state.world.net.tick(state.world.clock.now());
      await state.world.say("a", "I went, but the other person never showed up.");
      state.world.clock.set(state.meeting + 5 * DAY);
      await state.world.net.tick(state.world.clock.now());
      expectConfirmed(state, cleans);
    },
  );
});

test("clean attendance keeps an unsettled strike in local and projected evidence until settlement", async () => {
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
  const saved = world.net.exportState();
  const member = saved.members.find(m => m.id === "b")!;
  expect(member.provisionalNoShow).toBe(true);
  member.completedSinceNoShow = 1;
  projected = recordReliabilityChange(projected, "clean_attendance");
  world.net.importState(saved);
  world.clock.set(meeting + 24 * HOUR);
  await world.net.tick(world.clock.now());
  await world.say("a", "It was great meeting Ben!");
  await world.say("b", "Had a great time meeting Ana!");
  const current = () => world.net.exportState().members.find(m => m.id === "b");
  expect(current()).toMatchObject({ completedSinceNoShow: 2, provisionalNoShow: true, strikes: 2 });
  expect(projected).toMatchObject({ completedSinceLastNoShow: 2, provisionalNoShow: true, strikes: 2 });
  world.clock.set(meeting + 5 * DAY);
  await world.net.tick(world.clock.now());
  expect(current()).toMatchObject({ provisionalNoShow: false, strikes: 0 });
  expect(projected).toMatchObject({ provisionalNoShow: false, strikes: 0 });
});
