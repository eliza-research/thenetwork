// spec/meetupArrival.md, "Arrival relays require confirmed adults, active arrival phase, and clean safety checks"
// spec/memberInvitation.md, "A draft is valid for fifteen minutes from the request"
import { expect, test } from "vitest";
import { MINUTE } from "@thenetwork/core";
import { Mini } from "./mini.ts";

async function bookedPair() {
  const w = new Mini([
    { id: "a", name: "Ana Diaz", age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], quietHours: [23, 8] },
    { id: "b", name: "Ben Ito", age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], quietHours: [23, 8] },
  ], {
    seed: 1,
    growth: false,
    plans: false,
    memberInviteTurnAllowed: () => true,
    issueMemberInvite: () => ({ status: "review" as const, reviewId: `mir_${"a".repeat(32)}` }),
  });
  await w.onboard("a", "b");
  const id = w.propose(["a", "b"], { category: "hobby", objective: "a climbing session" });
  expect(id).toBeTruthy();
  await w.answerProbes(["a", "b"]);
  expect(w.meetings).toHaveLength(1);
  return { w, at: w.meetings[0]!.at };
}

const arrivedRelays = (w: Mini) => w.sent.filter(m => m.to === "b" && m.body.includes("just arrived"));

test("an arrival text relays to the booked partner in the active arrival window", async () => {
  const { w, at } = await bookedPair();
  w.clock.set(at - 10 * MINUTE);
  await w.say("a", "I'm here");
  expect(arrivedRelays(w)).toHaveLength(1);
});

test("an arrival text relays while an invite draft is open, and vouch evidence stays in the invite flow", async () => {
  const { w, at } = await bookedPair();
  w.clock.set(at - 10 * MINUTE);
  await w.say("a", "Invite my friend Sam");
  expect(w.net.memberList().find(m => m.id === "a")?.pendingInviteDraft?.firstName).toBe("Sam");
  await w.say("a", "I'm here");
  expect(arrivedRelays(w)).toHaveLength(1);
  await w.say("a", "3 years, well");
  expect(w.net.memberList().find(m => m.id === "a")?.pendingInviteDraft?.evidence).toBeTruthy();
});

test("a negated arrival text stays in the invite flow while a draft is open", async () => {
  const { w, at } = await bookedPair();
  w.clock.set(at - 10 * MINUTE);
  await w.say("a", "Invite my friend Sam");
  expect(w.net.memberList().find(m => m.id === "a")?.pendingInviteDraft?.firstName).toBe("Sam");
  await w.say("a", "I'm not here yet");
  expect(arrivedRelays(w)).toHaveLength(0);
  expect(w.net.memberList().find(m => m.id === "a")?.pendingInviteDraft?.firstName).toBe("Sam");
});
