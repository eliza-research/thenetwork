import { DAY, HOUR, MINUTE, type ReliabilityEvidence } from "@thenetwork/core";
import { Mini } from "./mini.ts";
import { describe, expect, test } from "vitest";
import { recordReliabilityChange } from "../src/member-reliability.ts";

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

  test("reversing after clean attendance still removes the provisional charge", () => {
    const reversed = recordReliabilityChange(
      provisionalThenClean(),
      "reverse_provisional_no_show",
    );
    expect(reversed.strikes).toBe(0);
    expect(reversed.provisionalNoShow).toBe(false);
  });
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
