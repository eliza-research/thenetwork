import { expect, test } from "vitest";
import { HOUR } from "@thenetwork/core";
import { Mini } from "./mini.ts";

test("a trust watch that removes a booked member adds no late-cancel strikes", async () => {
  const sim = new Mini([
    { id: "b1", name: "Bianca Lin", age: 29, area: "SoHo", interests: ["coffee", "books"], quietHours: [23, 7] },
    { id: "b2", name: "Bruno Patel", age: 30, area: "SoHo", interests: ["coffee", "books"], quietHours: [23, 7] },
  ], { app: "friends", city: "nyc", plans: false, growth: false, arrivalBriefs: false });

  sim.verify("b1", "b2");
  await sim.onboard("b1", "b2");
  const oppId = sim.propose(["b1", "b2"]);
  await sim.answerProbes(["b1", "b2"]);
  const opp = sim.net.opps.get(oppId)!;
  expect(opp.stage).toBe("scheduled");

  sim.clock.set(opp.meetingAt! - 2 * HOUR);
  sim.net.trust.add("b1", sim.clock.now(), "contact_extraction", 3);
  expect(sim.net.trust.level("b1")).toBe("watch");
  expect(opp.status.get("b1")).toBe("dropped");

  const member = sim.net.exportState().members.find(m => m.id === "b1")!;
  expect(member.lateCancels4h ?? 0).toBe(0);
  expect(member.strikes ?? 0).toBe(0);
});

test("a member who pauses their membership inside 4 hours of a booked meeting gets the late-cancel strikes", async () => {
  const sim = new Mini([
    { id: "b1", name: "Bianca Lin", age: 29, area: "SoHo", interests: ["coffee", "books"], quietHours: [23, 7] },
    { id: "b2", name: "Bruno Patel", age: 30, area: "SoHo", interests: ["coffee", "books"], quietHours: [23, 7] },
  ], { app: "friends", city: "nyc", plans: false, growth: false, arrivalBriefs: false });

  sim.verify("b1", "b2");
  await sim.onboard("b1", "b2");
  const oppId = sim.propose(["b1", "b2"]);
  await sim.answerProbes(["b1", "b2"]);
  const opp = sim.net.opps.get(oppId)!;
  expect(opp.stage).toBe("scheduled");

  sim.clock.set(opp.meetingAt! - 2 * HOUR);
  Object.assign(sim.members.find(m => m.id === "b1")!, { accountStatus: "paused" });
  await sim.say("b1", "hi");
  expect(opp.status.get("b1")).toBe("dropped");

  const member = sim.net.exportState().members.find(m => m.id === "b1")!;
  expect(member.lateCancels4h ?? 0).toBe(1);
  expect(member.strikes ?? 0).toBe(2);
});
