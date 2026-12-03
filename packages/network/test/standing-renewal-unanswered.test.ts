import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";

const climber = { id: "a", name: "Alice Able", age: 30, interests: ["climbing"] };
const RENEWAL_TEXT = /Still looking for “find a regular climbing partner”\? Reply KEEP/;

async function setupRenewalSent() {
  const x = new Mini([climber], { seed: 1, inlineJudge: holdEveryItem.inline, onboardingRequests: false, plans: false, growth: false });
  await x.onboard("a");
  await x.say("a", "Find me a climbing partner.");
  await x.net.tick(x.clock.now());
  const deadline = x.net.standingView("a").entries[0]!.endsAt!;
  const dayStart = Math.floor((deadline - 4 * DAY) / DAY) * DAY;
  const slotOpen = dayStart + 19 * HOUR;
  x.clock.set(slotOpen);
  await x.net.tick(x.clock.now());
  expect(x.to("a").filter(m => RENEWAL_TEXT.test(m.body))).toHaveLength(1);
  return { x, slotOpen };
}

function memberState(x: Mini) {
  return x.net.exportState().members.find(m => m.id === "a")!;
}

test("an unanswered standing renewal question does not count toward the two-unanswered pause", async () => {
  const { x, slotOpen } = await setupRenewalSent();

  x.clock.set(slotOpen + 73 * HOUR);
  await x.net.tick(x.clock.now());

  const member = memberState(x);
  expect(member.pendingAsks).toHaveLength(0);
  expect(member.unanswered).toBe(0);
  expect(member.onlyWhenAsked).toBe(false);
});

test("one unanswered invitation plus an unanswered standing renewal question does not pause new offers", async () => {
  const { x, slotOpen } = await setupRenewalSent();
  const state = x.net.exportState();
  const member = state.members.find(m => m.id === "a")!;
  member.pendingAsks.push({ kind: "probe", at: slotOpen, opportunityId: "opp-1", deliveryId: "invite-1", acceptedAt: slotOpen });
  x.net.importState(state);

  x.clock.set(slotOpen + 73 * HOUR);
  await x.net.tick(x.clock.now());

  const after = memberState(x);
  expect(after.unanswered).toBe(1);
  expect(after.onlyWhenAsked).toBe(false);
});
