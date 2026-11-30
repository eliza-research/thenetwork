import { expect, test } from "vitest";
import { HOUR } from "@thenetwork/core";
import { standingIntentCommand } from "../src/standing-intents.ts";
import { noneYetDeliveryKey, storedNoneYetCurrent, type NetworkState } from "../src/network.ts";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";

const climber = { id: "a", name: "Alice Able", age: 30, interests: ["climbing"] };
const belayer = { id: "b", name: "Boris Bell", age: 32, interests: ["climbing"], skills: ["climbing_belay"], shareable: true };

// spec/memberRequest.md, "Only the member's pending request for a withdrawn desire closes":
// the member who withdrew the request hears no "none yet" answer. A close notice that is
// still waiting for the member's send window when they withdraw must not go out.
test("a waiting none-yet notice stops when the member withdraws the request", async () => {
  const x = new Mini([climber, belayer], { inlineJudge: holdEveryItem.inline, onboardingRequests: false });
  await x.onboard("a", "b");
  await x.say("a", "Find me a climbing partner.");
  const request = x.net.exportState().requests.at(-1)!;
  const oppId = request.oppId!;
  await x.net.tick(x.clock.now());
  expect(x.net.review(oppId, "approve", { reviewer: "sim_staff" })).toBe(true);
  expect(await x.runUntil(() => x.probed("a"))).toBe(true);
  await x.say("a", "Yes, that works for me.");
  expect(await x.runUntil(() => x.probed("b"))).toBe(true);
  await x.until(22); // the requester's quiet hours: the close notice has to wait
  await x.say("b", "No, thanks.");
  expect(x.net.exportState().opps.find(o => o.id === oppId)!.stage).toBe("closed");
  expect(x.to("a").some(s => s.body.includes("keep an eye out"))).toBe(false);

  const list = standingIntentCommand("what am I looking for")!;
  expect(x.net.manageStandingIntents("a", list, true, "list-1").kind).toBe("reply");
  const pause = standingIntentCommand("pause 1")!;
  expect(x.net.manageStandingIntents("a", pause, true, "pause-1").kind).toBe("reply");
  const after = x.net.exportState().requests.find(r => r.id === request.id)!;
  expect(after).toMatchObject({ withdrawn: true, closed: true });

  const pausedAt = x.mark();
  await x.run(14 * HOUR);
  expect(x.sent.slice(pausedAt).filter(s => s.to === "a" && s.body.includes("keep an eye out"))).toEqual([]);
});

test("a waiting none-yet notice still sends while the request stands", async () => {
  const x = new Mini([climber, belayer], { inlineJudge: holdEveryItem.inline, onboardingRequests: false });
  await x.onboard("a", "b");
  await x.say("a", "Find me a climbing partner.");
  const request = x.net.exportState().requests.at(-1)!;
  const oppId = request.oppId!;
  await x.net.tick(x.clock.now());
  expect(x.net.review(oppId, "approve", { reviewer: "sim_staff" })).toBe(true);
  expect(await x.runUntil(() => x.probed("a"))).toBe(true);
  await x.say("a", "Yes, that works for me.");
  expect(await x.runUntil(() => x.probed("b"))).toBe(true);
  await x.until(22);
  await x.say("b", "No, thanks.");
  expect(x.net.exportState().opps.find(o => o.id === oppId)!.stage).toBe("closed");
  await x.run(14 * HOUR);
  expect(x.to("a").some(s => s.body.includes("keep an eye out"))).toBe(true);
});

test("the stored none-yet check follows the request state", () => {
  const state = {
    declinedIds: [],
    requests: [{ id: "rq1", memberId: "a", kind: "people", category: "hobby", tags: [], at: 0, outcome: "none" }],
  } as unknown as NetworkState;
  const key = noneYetDeliveryKey("rq1", "a", 123);
  expect(storedNoneYetCurrent(state, "a", key)).toBe(true);
  expect(storedNoneYetCurrent(state, "b", key)).toBe(false);
  state.requests[0]!.withdrawn = true;
  expect(storedNoneYetCurrent(state, "a", key)).toBe(false);
  state.requests[0]!.withdrawn = false;
  state.requests[0]!.closed = true;
  expect(storedNoneYetCurrent(state, "a", key)).toBe(false);
});
