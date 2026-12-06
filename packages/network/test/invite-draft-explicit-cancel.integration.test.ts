// spec/opportunityLifecycle.md, "An explicit cancellation selects the named upcoming meeting"
import { expect, test } from "vitest";
import { Mini } from "./mini.ts";

async function bookedWithInviteDraft() {
  const ids = ["a", "b"];
  const w = new Mini(ids.map(id => ({
    id, name: `${id.toUpperCase()}nton Q`, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"],
    skills: ["belaying"], wants: [{ objective: "find a climbing partner", category: "hobby" as const }],
  })), {
    plans: false,
    memberInviteTurnAllowed: () => true,
    issueMemberInvite: () => ({ status: "review" as const, reviewId: `mir_${"a".repeat(32)}` }),
  });
  await w.onboard(...ids);
  w.propose(ids);
  await w.answerProbes(ids);
  expect(w.meetings).toHaveLength(1);
  const state = w.net.exportState();
  const booked = state.opps.find(opp => opp.stage === "scheduled")!;
  state.opps = [{ ...booked, meetingAt: Date.UTC(2026, 9, 5, 23) }];
  w.net.importState(state);
  expect(w.net.memberList().find(m => m.id === "a")?.awaiting?.kind).toBe("booked");
  await w.say("a", "Invite my friend Sam");
  expect(w.net.memberList().find(m => m.id === "a")?.pendingInviteDraft?.firstName).toBe("Sam");
  return { w, booked };
}

test("a plain explicit cancellation closes the booking while an invite draft is open", async () => {
  const { w, booked } = await bookedWithInviteDraft();
  await w.say("a", "Cancel tonight, sorry");
  expect(w.net.opps.get(booked.id)?.stage).toBe("closed");
  expect(w.log("booked_cancelled").map(entry => entry.detail.oppId)).toEqual([booked.id]);
});

test("a date/time explicit cancellation closes the booking while an invite draft is open, and vouch evidence stays in the invite flow", async () => {
  const { w, booked } = await bookedWithInviteDraft();
  const marker = w.mark();
  await w.say("a", "3 years, well");
  expect(w.to("a", marker).map(send => send.body).join(" ")).toContain("Sam");
  expect(w.net.memberList().find(m => m.id === "a")?.pendingInviteDraft?.evidence).toBeTruthy();
  await w.say("a", "Please cancel my meeting on 2026-10-05 at 19:00");
  expect(w.net.opps.get(booked.id)?.stage).toBe("closed");
  expect(w.log("booked_cancelled").map(entry => entry.detail.oppId)).toEqual([booked.id]);
});
