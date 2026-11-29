import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { localDateParts, NY } from "../src/outreach.ts";

const ids = ["a", "b", "c", "d", "e", "f"];
const members = ids.map(id => ({ id, name: `${id.toUpperCase()}nton Q`, age: 30, area: "Prospect Heights", interests: ["coffee", "climbing"] }));
const offerText = /weekly thing with the same people/;

async function setupDeferredCrewOffer() {
  const w = new Mini(members, { inlineJudge: holdEveryItem.inline, plans: true, matchingEnabled: true });
  await w.onboard(...ids);
  expect(await w.runUntil(() => w.net.reviewQueue().some(q => q.origin === "planner"), 14 * DAY)).toBe(true);
  const q = w.net.reviewQueue().find(q => q.origin === "planner")!;
  expect(w.net.review(q.oppId, "approve", { reviewer: "sim_staff", revision: q.revision })).toBe(true);
  await w.answerProbes(ids);
  const plan = w.net.exportState().opps.find(o => o.id === q.oppId)!;
  expect(plan.stage).toBe("scheduled");
  const going = plan.status.filter(([, status]) => status === "yes").map(([id]) => id);
  expect(going).toContain("a");
  expect(going).toContain("b");
  expect(going).toContain("c");
  await w.run(plan.plan!.window.start + HOUR - w.clock.now());
  for (const id of going) await w.say(id, "Thanks for arranging this.");
  await w.run(3 * HOUR);
  // Advance to 22:00 local NYC time (inside default 21:00-09:00 quiet hours) before triggering crew offer.
  const hourNow = localDateParts(w.clock.now(), NY).hour;
  const hoursUntil22 = (22 - hourNow + 24) % 24 || 24;
  await w.run(hoursUntil22 * HOUR);
  expect(localDateParts(w.clock.now(), NY).hour).toBe(22);

  await w.say("a", "We all came, it was great. I'd do it again.");
  await w.say("b", "We all came, it was great. I'd do it again.");
  const from = w.mark();
  for (const id of going.filter(x => x !== "a" && x !== "b")) {
    await w.say(id, "We all came, it was great. I'd do it again.");
  }
  // Because it is 22:00 local time, the standalone crew offers for a and b are deferred until quiet hours end.
  expect(w.to("a", from).map(s => s.body).join(" ")).not.toMatch(offerText);
  expect(w.to("b", from).map(s => s.body).join(" ")).not.toMatch(offerText);
  expect(w.net.exportState().deferred.some(d => d.memberId === "a" && d.o.hook?.t === "crew_offer")).toBe(true);
  expect(w.net.exportState().deferred.some(d => d.memberId === "b" && d.o.hook?.t === "crew_offer")).toBe(true);
  return { w, from };
}

test("a deferred crew offer is not sent after the recipient is placed on trust watch during quiet hours", async () => {
  const { w, from } = await setupDeferredCrewOffer();
  w.net.trust.add("b", w.clock.now(), "contact_extraction", 3);
  expect(w.net.trust.level("b")).toBe("watch");

  // Advance 24h so quiet hours and the member's send slot both pass.
  await w.run(24 * HOUR);

  expect(w.to("b", from).map(s => s.body).join(" ")).not.toMatch(offerText);
  // Eligible control peer still receives their deferred crew offer once quiet hours end.
  expect(w.to("a", from).map(s => s.body).join(" ")).toMatch(offerText);
});

test("a deferred crew offer is not sent after another crew member blocks the recipient during quiet hours", async () => {
  const { w, from } = await setupDeferredCrewOffer();
  await w.say("c", "block Bnton");
  expect(w.net.exportState().blocks).toContain("b|c");

  // Advance 24h so quiet hours and the member's send slot both pass.
  await w.run(24 * HOUR);

  expect(w.to("b", from).map(s => s.body).join(" ")).not.toMatch(offerText);
  expect(w.to("a", from).map(s => s.body).join(" ")).toMatch(offerText);
});
