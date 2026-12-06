import { expect, test } from "vitest";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { memberInvitationLink, parseBringAFriendCommand, type MemberInviteRequest } from "../src/index.ts";

const climber = { id: "a", name: "Alice Able", age: 30, interests: ["climbing"] };
const belayer = { id: "b", name: "Boris Bell", age: 32, interests: ["climbing"], skills: ["climbing_belay"], shareable: true };

async function bookedPair() {
  const token = "F".repeat(43);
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

const statusOf = (opp: ReturnType<typeof Object>, id: string) =>
  new Map((opp as { status: [string, string][] }).status).get(id);

test("baseline: a bring +1 ask on a confirmed intro starts the invite flow and leaves the booking scheduled", async () => {
  const { x, opp } = await bookedPair();
  const mark = x.mark();
  await x.say("a", "Can I bring a +1?");
  expect(x.to("a", mark).some(m => /friend's first name/i.test(m.body))).toBe(true);
  expect(opp().stage).toBe("scheduled");
  expect(statusOf(opp(), "a")).toBe("yes");
  expect(x.to("b", mark)).toHaveLength(0);
});

test.each([
  "Can I add one guest?",
  "Can I add a guest?",
  "I want to add a guest",
])("an add-guest ask (%s) on a confirmed intro starts the invite flow and leaves the booking scheduled", async text => {
  const { x, opp } = await bookedPair();
  const mark = x.mark();
  await x.say("a", text);
  expect(x.to("a", mark).some(m => /friend's first name/i.test(m.body))).toBe(true);
  expect(opp().stage).toBe("scheduled");
  expect(statusOf(opp(), "a")).toBe("yes");
  expect(x.to("b", mark)).toHaveLength(0);
});

test("parser: direct add-guest asks read as +1 asks, non-direct forms stay unread", () => {
  for (const text of ["Can I add one guest?", "Can I add a guest?", "add a guest", "I want to add a guest", "please add one guest", "add a +1"]) {
    expect(parseBringAFriendCommand(text)).toEqual({});
  }
  for (const text of ["I don't want to add a guest", "Can I add a guest room?", "add a guest list", "add a guest speaker", "Can I add a guest-room?", "add a guest-list", "add a guest-speaker", "Can I bring my friend's camera?"]) {
    expect(parseBringAFriendCommand(text)).toBeUndefined();
  }
});
