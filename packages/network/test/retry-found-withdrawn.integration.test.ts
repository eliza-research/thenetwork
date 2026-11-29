import { expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { standingIntentCommand } from "../src/standing-intents.ts";
import { Mini } from "./mini.ts";

const climber = { id: "a", name: "Alice Able", age: 30, interests: ["climbing"], quietHours: [0, 23] as [number, number] };
const belayer = { id: "b", name: "Boris Bell", age: 32, interests: ["climbing"], skills: ["climbing_belay"], shareable: true, wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }] };

// spec/memberRequest.md, "Only the member's pending request for a withdrawn desire closes":
// the member who withdrew the request hears no retry note, because the member stopped the search.
test("a withdrawn request hears no retry note", async () => {
  const x = new Mini([climber], { onboardingRequests: false });
  await x.onboard("a");
  await x.say("a", "Find me a climbing partner.");
  await x.net.tick(x.clock.now());
  expect(x.net.exportState().requests.at(-1)?.outcome).toBe("none");

  x.add(belayer);
  await x.onboard("b");
  const began = await x.runUntil(() => x.net.exportState().opps.some(o => o.stage === "probing"), 3 * DAY);
  expect(began).toBe(true);
  const probing = x.net.exportState().opps.find(o => o.stage === "probing")!;
  expect(probing.retry).toBe(true);
  expect(x.sent.some(s => s.to === "a" && s.body.includes("may have found someone"))).toBe(false);

  const list = standingIntentCommand("what am I looking for");
  expect(list).toBeDefined();
  x.net.manageStandingIntents("a", list!, true, "list-1");
  const pause = standingIntentCommand("pause 1");
  expect(pause).toBeDefined();
  const paused = x.net.manageStandingIntents("a", pause!, true, "pause-1");
  expect(paused.kind).toBe("reply");
  expect(x.net.exportState().requests.at(-1)?.withdrawn).toBe(true);
  expect(x.net.exportState().opps.find(o => o.id === probing.id)?.stage).toBe("probing");

  await x.run(2 * DAY);
  expect(x.sent.some(s => s.to === "a" && s.body.includes("may have found someone"))).toBe(false);
});

test("a live request still hears the retry note", async () => {
  const x = new Mini([climber], { onboardingRequests: false });
  await x.onboard("a");
  await x.say("a", "Find me a climbing partner.");
  await x.net.tick(x.clock.now());
  x.add(belayer);
  await x.onboard("b");
  await x.run(2 * DAY);
  expect(x.sent.some(s => s.to === "a" && s.body.includes("may have found someone"))).toBe(true);
});
