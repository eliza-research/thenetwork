import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { standingIntentCommand } from "../src/standing-intents.ts";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";

const climber = { id: "a", name: "Alice Able", age: 30, interests: ["climbing"] };
const RENEWAL_TEXT = /Still looking for “find a regular climbing partner”\? Reply KEEP/;

async function setupDueWant() {
  const x = new Mini([climber], { seed: 1, inlineJudge: holdEveryItem.inline, onboardingRequests: false, plans: false, growth: false });
  await x.onboard("a");
  await x.say("a", "Find me a climbing partner.");
  await x.net.tick(x.clock.now());
  const deadline = x.net.standingView("a").entries[0]!.endsAt!;
  const dayStart = Math.floor((deadline - 4 * DAY) / DAY) * DAY;
  return { x, offSlot: dayStart + 14 * HOUR, slotOpen: dayStart + 19 * HOUR };
}

function renewals(x: Mini) {
  return x.to("a").filter(m => RENEWAL_TEXT.test(m.body));
}

test("a standing renewal deferred outside the send window waits 24h after slot-open refusal then retries once", async () => {
  const { x, offSlot, slotOpen } = await setupDueWant();
  x.clock.set(offSlot);
  const st = x.net.exportState();
  const member = st.members.find(m => m.id === "a")!;
  member.unsol = { state: [slotOpen - 7 * DAY + HOUR] };
  x.net.importState(st);

  await x.net.tick(x.clock.now());
  expect(renewals(x)).toHaveLength(0);

  x.clock.set(slotOpen);
  await x.net.tick(x.clock.now());
  expect(renewals(x)).toHaveLength(0);

  x.clock.set(slotOpen + HOUR);
  await x.net.tick(x.clock.now());
  expect(renewals(x)).toHaveLength(0);

  x.clock.set(slotOpen + DAY);
  await x.net.tick(x.clock.now());
  expect(renewals(x)).toHaveLength(1);

  x.clock.set(slotOpen + DAY + HOUR);
  await x.net.tick(x.clock.now());
  expect(renewals(x)).toHaveLength(1);
});

test("a standing renewal deferred while paused and later resumed before deadline is still asked once", async () => {
  const { x, offSlot, slotOpen } = await setupDueWant();
  x.clock.set(offSlot);

  await x.net.tick(x.clock.now());
  expect(renewals(x)).toHaveLength(0);

  x.clock.set(offSlot + HOUR);
  x.net.manageStandingIntents("a", standingIntentCommand("what am I looking for")!, true, "list-1");
  x.net.manageStandingIntents("a", standingIntentCommand("pause 1")!, true, "pause-1");
  await x.net.tick(x.clock.now());
  expect(renewals(x)).toHaveLength(0);

  x.clock.set(offSlot + 2 * HOUR);
  x.net.manageStandingIntents("a", standingIntentCommand("resume 1")!, true, "resume-1");

  x.clock.set(slotOpen);
  await x.net.tick(x.clock.now());
  expect(renewals(x)).toHaveLength(1);

  x.clock.set(slotOpen + DAY);
  await x.net.tick(x.clock.now());
  expect(renewals(x)).toHaveLength(1);
});

test("multiple ticks outside the send window queue a single standing renewal that sends once and accepts KEEP", async () => {
  const { x, offSlot, slotOpen } = await setupDueWant();
  x.clock.set(offSlot);
  await x.net.tick(x.clock.now());
  x.clock.set(offSlot + HOUR);
  await x.net.tick(x.clock.now());
  expect(x.net.exportState().deferred.filter(d => d.o.hook?.t === "standing_renewal")).toHaveLength(1);
  expect(renewals(x)).toHaveLength(0);

  x.clock.set(slotOpen);
  await x.net.tick(x.clock.now());
  expect(renewals(x)).toHaveLength(1);
  expect(x.net.standingView("a").entries[0]?.status).toBe("waiting_on_you");

  const kept = x.net.manageStandingIntents("a", standingIntentCommand("keep")!, true, "keep-1");
  expect(kept.kind).toBe("reply");
  expect(x.net.standingView("a").entries[0]?.status).toBe("active");
});
