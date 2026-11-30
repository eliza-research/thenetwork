import { expect, test } from "vitest";
import { MINUTE } from "@thenetwork/core";
import { Mini } from "./mini.ts";

test("a deferred arrival relay is suppressed after the arrival phase closes", async () => {
  const results: Record<string, { relays: number; deferred: number }> = {};
  for (const mode of ["late", "open"] as const) {
    const w = new Mini([
      { id: "a", name: "Ana Diaz", age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], quietHours: [23, 8] },
      { id: "b", name: "Ben Ito", age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], quietHours: [23, 8] },
    ], { seed: 1, growth: false });

    await w.onboard("a", "b");
    const id = w.propose(["a", "b"], { category: "hobby", objective: "a climbing session" });
    expect(id).toBeTruthy();
    await w.answerProbes(["a", "b"]);
    expect(w.meetings.length).toBe(1);
    const at = w.meetings[0]!.at;

    const relays = () => w.sent.filter(m => m.to === "b" && m.meta.type === "relay").length;
    const deferredRelays = () => w.net.exportState().deferred.filter(d => d.memberId === "b" && d.kind === "relay").length;

    // Ben's quiet hours cover the meeting start, so Ana's arrival update waits.
    const hour = new Date(at).getUTCHours();
    w.members.find(m => m.id === "b")!.prefs.quietHours = [hour - 5, hour + 2];
    w.clock.set(at - 10 * MINUTE);
    await w.say("a", "I'm here by the front entrance");
    expect(relays()).toBe(0);
    expect(deferredRelays()).toBe(1);

    // The window opens either inside the arrival phase or after it has closed.
    w.members.find(m => m.id === "b")!.prefs.quietHours = [23, 8];
    w.clock.set(mode === "open" ? at + 20 * MINUTE : at + 50 * MINUTE);
    await w.net.tick(w.clock.now());

    results[mode] = { relays: relays(), deferred: deferredRelays() };
  }

  expect(results).toEqual({
    late: { relays: 0, deferred: 0 },
    open: { relays: 1, deferred: 0 },
  });
});

test("a deferred early running-late relay survives pre-brief ticks and goes out when the window opens", async () => {
  const w = new Mini([
    { id: "a", name: "Ana Diaz", age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], quietHours: [23, 8] },
    { id: "b", name: "Ben Ito", age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], quietHours: [23, 8] },
  ], { seed: 1, growth: false });

  await w.onboard("a", "b");
  const id = w.propose(["a", "b"], { category: "hobby", objective: "a climbing session" });
  expect(id).toBeTruthy();
  await w.answerProbes(["a", "b"]);
  expect(w.meetings.length).toBe(1);
  const at = w.meetings[0]!.at;

  const relays = () => w.sent.filter(m => m.to === "b" && m.meta.type === "relay").length;
  const deferredRelays = () => w.net.exportState().deferred.filter(d => d.memberId === "b" && d.kind === "relay").length;

  // Ben's quiet hours cover the early running-late notice, so the relay waits.
  const hour = new Date(at).getUTCHours();
  w.members.find(m => m.id === "b")!.prefs.quietHours = [hour - 5, hour + 2];
  w.clock.set(at - 50 * MINUTE);
  await w.say("a", "running 20 min late, sorry");
  expect(relays()).toBe(0);
  expect(deferredRelays()).toBe(1);

  // A tick still inside pre-brief must not drop the relay for good.
  w.clock.set(at - 40 * MINUTE);
  await w.net.tick(w.clock.now());
  expect(relays()).toBe(0);
  expect(deferredRelays()).toBe(1);

  // The window opens before the arrival phase ends, so the relay goes out.
  w.members.find(m => m.id === "b")!.prefs.quietHours = [23, 8];
  w.clock.set(at - 10 * MINUTE);
  await w.net.tick(w.clock.now());
  expect(relays()).toBe(1);
  expect(deferredRelays()).toBe(0);
});
