import { expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { copy } from "../src/copy.ts";
import { Mini } from "./mini.ts";

// A deferred none-yet notice carries the growth invite ask ("reply with their first name").
// While a probe question is open, that ask must wait: sending it would replace the member's
// pending probe answer slot, so their "yes" to the probe is read as a growth reply instead.
test("a deferred none-yet growth ask waits while a probe question is open", async () => {
  const w = new Mini(
    [
      { id: "p1", name: "Mira Chen", age: 31, area: "Greenpoint", interests: ["climbing"] },
      { id: "p2", name: "Noah Patel", age: 34, area: "Williamsburg", interests: ["climbing"] },
    ],
    { growth: true },
  );
  w.net.init({ ...w.ctx(), invite: (_inviter, first) => first.toLowerCase() });
  await w.onboard("p1", "p2");

  const oppId = w.propose(["p1", "p2"], { category: "hobby", objective: "Find a climbing partner" });
  expect(await w.runUntil(() => w.probed("p1"), 2 * DAY)).toBe(true);

  // p1 also has a standing request that found nobody; its none-yet notice is waiting to go out.
  const state = w.net.exportState();
  state.requests.push({
    id: "req_none_1", memberId: "p1", at: w.clock.now(), kind: "people", category: "hobby",
    tags: ["climbing"], outcome: "none", toldNone: true,
  } as (typeof state.requests)[number]);
  state.deferred.push({
    memberId: "p1",
    body: copy.requestNoneYet("a climbing partner", true),
    meta: { type: "info" },
    kind: "info",
    o: { hook: { t: "none_yet", requestId: "req_none_1", growth: true } },
    timing: "logistics",
  } as (typeof state.deferred)[number]);
  w.net.importState(state);
  expect(w.probed("p1")).toBe(true);

  const noneYetSent = () => w.sent.filter(s => s.to === "p1" && /couldn't find someone/.test(s.body)).length;
  const awaiting = () => w.net.memberList().find(m => m.id === "p1")?.awaiting?.kind;

  await w.net.tick(w.clock.now());
  expect(noneYetSent()).toBe(0);
  expect(awaiting()).toBe("probe");

  // The probe answer still reaches the probe.
  await w.say("p1", "yes");
  expect(w.net.opps.get(oppId)?.status.get("p1")).toBe("available");

  // Once the probe question closes, the waiting none-yet notice goes out.
  await w.net.tick(w.clock.now());
  expect(noneYetSent()).toBe(1);
});
