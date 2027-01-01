// spec/memberInvitation.md, "A draft is valid for fifteen minutes from the request"
import { expect, test } from "vitest";
import { Mini } from "./mini.ts";

async function bookedPair() {
  const w = new Mini([
    { id: "a", name: "Ana Diaz", age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], quietHours: [23, 8] },
    { id: "b", name: "Ben Ito", age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], quietHours: [23, 8] },
    { id: "c", name: "Cyd Park", age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], quietHours: [23, 8] },
  ], {
    seed: 1,
    growth: false,
    plans: false,
    memberInviteTurnAllowed: () => true,
    issueMemberInvite: () => ({ status: "review" as const, reviewId: `mir_${"a".repeat(32)}` }),
  });
  await w.onboard("a", "b", "c");
  const id = w.propose(["a", "b"], { category: "hobby", objective: "a climbing session" });
  expect(id).toBeTruthy();
  await w.answerProbes(["a", "b"]);
  expect(w.meetings).toHaveLength(1);
  const opp = w.net.opps.get(id!)!;
  expect(opp.stage).toBe("scheduled");
  return { w, oppId: id!, venueId: opp.venueId };
}

async function openInviteDraft(w: Mini, id: string) {
  await w.say(id, "Invite my friend Sam");
  expect(w.net.memberList().find(m => m.id === id)?.pendingInviteDraft?.firstName).toBe("Sam");
}

test("a venue change text swaps the booked venue when no invite draft is open", async () => {
  const { w, oppId, venueId } = await bookedPair();

  await w.say("a", "can we change the venue?");

  expect(w.net.opps.get(oppId)!.venueId).not.toBe(venueId);
  expect(w.log("venue_swapped")).toHaveLength(1);
});

test.each([
  "can we change the venue?",
  "let's meet somewhere else",
  "swap the venue please",
])("a venue change text %s swaps the booked venue while an invite draft is open", async text => {
  const { w, oppId, venueId } = await bookedPair();
  await openInviteDraft(w, "a");
  const marker = w.mark();

  await w.say("a", text);

  const opp = w.net.opps.get(oppId)!;
  expect(opp.venueId).not.toBe(venueId);
  expect(opp.stage).toBe("scheduled");
  expect(w.log("venue_swapped")).toHaveLength(1);
  expect(w.to("b", marker).some(m => m.body.includes(opp.venue!))).toBe(true);
  expect(w.net.memberList().find(m => m.id === "a")?.pendingInviteDraft?.firstName).toBe("Sam");

  await w.say("a", "3 years, well");
  expect(w.net.memberList().find(m => m.id === "a")?.pendingInviteDraft?.evidence).toBeTruthy();
});

test.each([
  "please don't change the venue",
  "let's meet somewhere else if it rains",
  "3 years, well",
])("a non-request text %s stays in the invite flow while a draft is open", async text => {
  const { w, oppId, venueId } = await bookedPair();
  await openInviteDraft(w, "a");

  await w.say("a", text);

  expect(w.net.opps.get(oppId)!.venueId).toBe(venueId);
  expect(w.log("venue_swapped")).toEqual([]);
  expect(w.net.memberList().find(m => m.id === "a")?.pendingInviteDraft?.firstName).toBe("Sam");
});

test("a venue change text with no booked meeting stays in the invite flow", async () => {
  const { w } = await bookedPair();
  await openInviteDraft(w, "c");

  await w.say("c", "can we change the venue?");

  expect(w.log("venue_swapped")).toEqual([]);
  expect(w.net.memberList().find(m => m.id === "c")?.pendingInviteDraft?.firstName).toBe("Sam");
});
