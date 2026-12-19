// spec/meetingReschedule.md, "Only independent answers to the current offer can change the booking"
// spec/memberInvitation.md, "A draft is valid for fifteen minutes from the request"
import { expect, test } from "vitest";
import { HOUR } from "@thenetwork/core";
import { PLAN_VENUES } from "../src/plans.ts";
import { localBookingStart } from "../src/rescheduling.ts";
import { Mini } from "./mini.ts";

const ids = ["a", "b", "c"];
const originalAt = Date.UTC(2026, 9, 10, 17);
const proposedAt = Date.UTC(2026, 9, 11, 18);
const request = `RESCHEDULE ${localBookingStart(originalAt)} TO ${localBookingStart(proposedAt)}`;

async function bookedWithOffer() {
  const w = new Mini(ids.map(id => ({
    id, name: `${id.toUpperCase()}nton Q`, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"],
    skills: ["belaying"], wants: [{ objective: "find climbing partners", category: "hobby" as const }],
  })), {
    plans: false,
    memberInviteTurnAllowed: () => true,
    issueMemberInvite: () => ({ status: "review" as const, reviewId: `mir_${"a".repeat(32)}` }),
  });
  await w.onboard(...ids);
  const id = w.propose(ids);
  await w.answerProbes(ids);
  expect(w.meetings).toHaveLength(1);
  const state = w.net.exportState();
  const opp = state.opps.find(item => item.id === id)!;
  const venue = PLAN_VENUES.find(place => place.id === "mccarren-park")!;
  Object.assign(opp, { meetingAt: originalAt, venue: venue.name, venueArea: venue.area });
  w.net.importState(state);
  await w.say("b", "Thanks");
  expect(w.net.memberList().find(m => m.id === "b")?.awaiting).toBeUndefined();
  await w.say("a", request);
  await w.run(HOUR);
  const booking = () => w.net.exportState().opps.find(item => item.id === id)!;
  expect(booking()).toMatchObject({ meetingAt: originalAt, reschedule: { accepted: [], roster: ids } });
  const vote = (member: string) => {
    const line = w.to(member).find(message => message.body.includes("Reply RESCHEDULE YES"))?.body;
    expect(line).toBeDefined();
    return /RESCHEDULE YES [a-p]{16}/.exec(line!)![0];
  };
  const openInviteDraft = async () => {
    await w.say("b", "Invite my friend Sam");
    expect(w.net.memberList().find(m => m.id === "b")?.pendingInviteDraft?.firstName).toBe("Sam");
  };
  return { w, booking, vote, openInviteDraft };
}

test("baseline: reschedule answers commit the new time when no invite draft is open", async () => {
  const { w, booking, vote } = await bookedWithOffer();
  await w.say("b", "yes");
  expect(booking().reschedule?.accepted).toEqual(["b"]);
  await w.say("c", vote("c"));
  await w.say("a", vote("a"));
  expect(booking()).toMatchObject({ meetingAt: proposedAt, scheduleRevision: 1, confirmed: ids });
  expect(booking().reschedule).toBeUndefined();
});

test("a bare yes answers the reschedule offer while an invite draft is open, and the draft stays open", async () => {
  const { w, booking, openInviteDraft } = await bookedWithOffer();
  await openInviteDraft();
  await w.say("b", "yes");
  expect(booking()).toMatchObject({ meetingAt: originalAt, reschedule: { accepted: ["b"] } });
  const marker = w.mark();
  await w.say("b", "3 years, well");
  expect(w.to("b", marker).map(send => send.body).join(" ")).toContain("Sam");
  expect(w.net.memberList().find(m => m.id === "b")?.pendingInviteDraft?.evidence).toBeTruthy();
});

test("a bare no closes the reschedule offer while an invite draft is open", async () => {
  const { w, booking, openInviteDraft } = await bookedWithOffer();
  await openInviteDraft();
  await w.say("b", "no");
  expect(booking()).toMatchObject({ stage: "scheduled", meetingAt: originalAt });
  expect(booking().reschedule).toBeUndefined();
});

test("a coded reschedule vote answers the offer while an invite draft is open", async () => {
  const { w, booking, vote, openInviteDraft } = await bookedWithOffer();
  await openInviteDraft();
  await w.say("b", vote("b"));
  expect(booking()).toMatchObject({ meetingAt: originalAt, reschedule: { accepted: ["b"] } });
});

test("non-votes stay in the invite flow while an invite draft is open", async () => {
  const { w, booking, vote, openInviteDraft } = await bookedWithOffer();
  await openInviteDraft();
  const wrongVote = vote("b").replace(/.$/, ch => ch === "a" ? "b" : "a");
  for (const text of [wrongVote, `${vote("b")}?`, "3 years, well"]) {
    const marker = w.mark();
    await w.say("b", text);
    expect(booking()).toMatchObject({ meetingAt: originalAt, reschedule: { accepted: [] } });
    expect(w.to("b", marker).map(send => send.body).join(" ")).toContain("Sam");
  }
  expect(w.net.memberList().find(m => m.id === "b")?.pendingInviteDraft?.evidence).toBeTruthy();
});
