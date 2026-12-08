import { expect, test } from "vitest";
import { memberInvitationLink, type MemberInviteRequest } from "../src/invitation.ts";
import { parseBringAFriendCommand } from "../src/network.ts";
import { Mini } from "./mini.ts";

test("a thanks-headed unnamed bring-a-friend request starts the same +1 name question", async () => {
  expect(parseBringAFriendCommand("bring my friend")).toEqual({});
  expect(parseBringAFriendCommand("bring my +1")).toEqual({});
  expect(parseBringAFriendCommand("thanks, bring my friend")).toEqual({});
  expect(parseBringAFriendCommand("thanks, bring my +1")).toEqual({});
  expect(parseBringAFriendCommand("thank you, bring my friend")).toEqual({});
  expect(parseBringAFriendCommand("thx, bring my +1")).toEqual({});
  expect(parseBringAFriendCommand("thanks so much, bring my friend")).toEqual({});
  expect(parseBringAFriendCommand("Thanks. Bring my friend.")).toEqual({});
  expect(parseBringAFriendCommand("please, bring my +1")).toEqual({});
  expect(parseBringAFriendCommand("thanks, bring a friend")).toEqual({});
  expect(parseBringAFriendCommand("thanks, can i bring my friend?")).toEqual({});
  expect(parseBringAFriendCommand("thanks, bring my friend Maya")).toEqual({ friendName: "Maya", relationship: "friend" });
  expect(parseBringAFriendCommand("thanks, don't bring my friend")).toBeUndefined();
  expect(parseBringAFriendCommand("thanks, I don't want to bring my friend")).toBeUndefined();
  expect(parseBringAFriendCommand("thanks, bring my friend's camera")).toBeUndefined();
  expect(parseBringAFriendCommand("Can I bring my friend's camera?")).toBeUndefined();

  const requests: MemberInviteRequest[] = [];
  const w = new Mini([{ id: "adult", name: "Rae Kim", age: 29, area: "Williamsburg" }], {
    growth: true,
    memberInviteTurnAllowed: () => true,
    issueMemberInvite: req => {
      requests.push(req);
      return { status: "issued", url: memberInvitationLink({ id: "ntwrk", domain: "ntwrk.party" }, "E".repeat(43)) };
    },
  });
  await w.onboard("adult");
  await w.say("adult", "thanks, bring my friend");
  expect(w.to("adult").some(m => /Want to bring a \+1\? Reply with your friend's first name/.test(m.body))).toBe(true);
  await w.say("adult", "Maya");
  expect(w.to("adult").some(m => /How long and how well have you known Maya/.test(m.body))).toBe(true);
  await w.say("adult", "2 years, well");
  await w.say("adult", "CONFIRM INVITE");
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ inviterId: "adult", firstName: "Maya", relationship: "friend" });
});
