import { expect, test } from "vitest";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { memberInvitationLink, type MemberInviteRequest } from "../src/index.ts";

const climber = { id: "a", name: "Alice Able", age: 30, interests: ["climbing"] };
const belayer = { id: "b", name: "Boris Bell", age: 32, interests: ["climbing"], skills: ["climbing_belay"], shareable: true };

async function bookedPair() {
  const token = "E".repeat(43);
  const link = memberInvitationLink({ id: "ntwrk", domain: "ntwrk.party" }, token);
  const requests: MemberInviteRequest[] = [];
  const x = new Mini([climber, belayer], {
    seed: 1,
    inlineJudge: holdEveryItem.inline,
    onboardingRequests: false,
    growth: true,
    memberInviteTurnAllowed: () => true,
    issueMemberInvite: req => {
      requests.push(req);
      return { status: "issued", url: link };
    },
  });
  await x.onboard("a", "b");
  await x.say("a", "Find me a climbing partner.");
  const request = x.net.exportState().requests.at(-1)!;
  const oppId = request.oppId!;
  await x.net.tick(x.clock.now());
  expect(x.net.review(oppId, "approve", { reviewer: "sim_staff" })).toBe(true);
  expect(await x.runUntil(() => x.probed("a"))).toBe(true);
  await x.say("a", "Yes, that works for me.");
  expect(await x.runUntil(() => x.probed("b"))).toBe(true);
  await x.say("b", "Yes, that works for me.");
  expect(await x.runUntil(() => x.meetings.length === 1)).toBe(true);
  const opp = () => x.net.exportState().opps.find(o => o.id === oppId)!;
  expect(opp().stage).toBe("scheduled");
  return { x, oppId, opp, requests };
}

const draftOf = (x: Mini) => x.net.memberList().find(m => m.id === "a")?.pendingInviteDraft;
const statusOf = (opp: ReturnType<typeof Object>, id: string) =>
  new Map((opp as { status: [string, string][] }).status).get(id);

test("baseline: a +1 ask on a confirmed intro starts the invite flow and leaves the booking scheduled", async () => {
  const { x, opp } = await bookedPair();
  const mark = x.mark();
  await x.say("a", "Can I bring a +1?");
  expect(x.to("a", mark).some(m => /\+1|friend's first name/i.test(m.body))).toBe(true);
  expect(opp().stage).toBe("scheduled");
  expect(statusOf(opp(), "a")).toBe("yes");
  expect(x.to("b", mark)).toHaveLength(0);
});

test("baseline: a named +1 on a confirmed intro opens a vouch draft and leaves the booking scheduled", async () => {
  const { x, opp } = await bookedPair();
  const mark = x.mark();
  await x.say("a", "Bring my friend Maya");
  expect(draftOf(x)?.firstName).toBe("Maya");
  expect(opp().stage).toBe("scheduled");
  expect(x.to("b", mark)).toHaveLength(0);
});

test.each([
  "My friend can't come anymore",
  "I don't want to bring my friend anymore",
  "My friend Maya can't make it",
  "My friend Mary Jane can't come anymore",
  "My friends can't come anymore",
  "I don't want to bring my friends anymore",
  "My friend can't come, but I'll still be there",
  "I can't bring my friend",
])("withdrawing the +1 (%s) keeps the member's own booking", async text => {
  const { x, opp } = await bookedPair();
  await x.say("a", "Bring my friend Maya");
  expect(draftOf(x)?.firstName).toBe("Maya");
  const mark = x.mark();
  await x.say("a", text);
  expect(opp().stage).toBe("scheduled");
  expect(statusOf(opp(), "a")).toBe("yes");
  expect(x.to("b", mark).map(m => m.body)).not.toContain("Quick update: this one is off now, sorry about that. I'll look for another time.");
});

test.each([
  "My friend can't attend tonight, and I can't attend tonight either",
  "My friend can't come and I can't make it either",
  "My friend can't come and I won't be there",
  "My friend can't come and I can't be there either",
  "My friend can't come, neither can I",
  "My friends can't come and I can't make it either",
  "I can't attend",
  "I can't make it",
])("declining own attendance alongside the guest (%s) still cancels the booking", async text => {
  const { x, opp } = await bookedPair();
  await x.say("a", text);
  expect(opp().stage).toBe("closed");
});

test.each([
  "My friend can't come anymore",
  "I don't want to bring my friend anymore",
  "My friend can't attend tonight",
  "She won't be able to come tomorrow",
  "Never mind, just me",
  "Remove my +1",
])("a +1 withdrawal with no draft (%s) does not cancel the member's own booking", async text => {
  const { x, opp } = await bookedPair();
  const mark = x.mark();
  await x.say("a", text);
  expect(opp().stage).toBe("scheduled");
  expect(statusOf(opp(), "a")).toBe("yes");
  expect(x.to("b", mark)).toHaveLength(0);
});

test("control: the exact cancel invite form clears the draft", async () => {
  const { x, opp } = await bookedPair();
  await x.say("a", "Bring my friend Maya");
  expect(draftOf(x)?.firstName).toBe("Maya");
  await x.say("a", "cancel invite");
  expect(draftOf(x)).toBeUndefined();
  expect(opp().stage).toBe("scheduled");
});
