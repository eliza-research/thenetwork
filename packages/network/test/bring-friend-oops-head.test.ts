import { expect, test } from "vitest";
import { memberInvitationLink, type MemberInviteRequest } from "../src/invitation.ts";
import { parseBringAFriendCommand } from "../src/network.ts";
import { Mini } from "./mini.ts";

test("an oops-headed unnamed bring-a-friend request starts the same +1 name question", async () => {
  expect(parseBringAFriendCommand("bring my friend")).toEqual({});
  expect(parseBringAFriendCommand("bring my +1")).toEqual({});
  expect(parseBringAFriendCommand("oops, bring my friend")).toEqual({});
  expect(parseBringAFriendCommand("oops, bring my +1")).toEqual({});
  expect(parseBringAFriendCommand("oops, bring a friend")).toEqual({});
  expect(parseBringAFriendCommand("oops, bring my plus-one")).toEqual({});
  expect(parseBringAFriendCommand("oops, can I bring my friend?")).toEqual({});
  expect(parseBringAFriendCommand("Oops, bring my friend")).toEqual({});
  expect(parseBringAFriendCommand("Oops. Bring my friend.")).toEqual({});
  expect(parseBringAFriendCommand("oops bring my friend")).toEqual({});
  expect(parseBringAFriendCommand("oops! bring my friend")).toEqual({});
  expect(parseBringAFriendCommand("oops, bring my friend Maya")).toEqual({ friendName: "Maya", relationship: "friend" });
  expect(parseBringAFriendCommand("oops, bring my friend Sara")).toEqual({ friendName: "Sara", relationship: "friend" });
  expect(parseBringAFriendCommand("oops, don't bring my friend")).toBeUndefined();
  expect(parseBringAFriendCommand("oops, I don't want to bring my friend")).toBeUndefined();
  expect(parseBringAFriendCommand("oops, bring my friend's camera")).toBeUndefined();
  expect(parseBringAFriendCommand("oops, bring my plus-one's jacket")).toBeUndefined();
  expect(parseBringAFriendCommand("oops, bring my plus-one\u2019s jacket")).toBeUndefined();
  expect(parseBringAFriendCommand("oops, bring my friend\u2019s jacket")).toBeUndefined();
  expect(parseBringAFriendCommand("oops, can I bring my plus-one's jacket")).toBeUndefined();
  expect(parseBringAFriendCommand("oops, bring a plus-one's jacket")).toBeUndefined();
  expect(parseBringAFriendCommand("oops, I'd like to bring my plus-one's jacket")).toBeUndefined();
  expect(parseBringAFriendCommand("oops, I want to bring my plus-one's jacket")).toBeUndefined();
  expect(parseBringAFriendCommand("oops, add my plus-one's jacket")).toBeUndefined();
  expect(parseBringAFriendCommand("oops, bring my +1's jacket")).toBeUndefined();
  expect(parseBringAFriendCommand("oops, bring my +1\u2019s jacket")).toBeUndefined();
  expect(parseBringAFriendCommand("can I bring my plus-one's jacket")).toBeUndefined();
  expect(parseBringAFriendCommand("bring my +1's jacket")).toBeUndefined();
  expect(parseBringAFriendCommand("oops, can I bring my plus-one")).toEqual({});
  expect(parseBringAFriendCommand("oops, bring a plus-one")).toEqual({});
  expect(parseBringAFriendCommand("oops, add my plus-one")).toEqual({});
  expect(parseBringAFriendCommand("oops, bring my +1")).toEqual({});
  expect(parseBringAFriendCommand("oops")).toBeUndefined();
  expect(parseBringAFriendCommand("oopsie, bring my friend")).toBeUndefined();
  expect(parseBringAFriendCommand("whoops, bring my friend")).toBeUndefined();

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
  await w.say("adult", "oops, bring my friend");
  expect(w.to("adult").some(m => /Want to bring a \+1\? Reply with your friend's first name/.test(m.body))).toBe(true);
  await w.say("adult", "Maya");
  expect(w.to("adult").some(m => /How long and how well have you known Maya/.test(m.body))).toBe(true);
  await w.say("adult", "2 years, well");
  await w.say("adult", "CONFIRM INVITE");
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ inviterId: "adult", firstName: "Maya", relationship: "friend" });
});

test("an oops-headed possessive plus-one phrase does not open a +1 invite", async () => {
  const world = new Mini([{ id: "adult", name: "Example Member", age: 29, area: "Williamsburg" }], {
    growth: true,
    memberInviteTurnAllowed: () => true,
    issueMemberInvite: () => {
      throw new Error("Unexpected invite issuance");
    },
  });
  await world.onboard("adult");
  await world.say("adult", "oops, bring my plus-one's jacket");
  expect(world.to("adult").map(message => message.body)).not.toEqual(
    expect.arrayContaining([expect.stringContaining("Want to bring a +1?")]),
  );
  await world.say("adult", "oops, can I bring my plus-one's jacket");
  expect(world.to("adult").map(message => message.body)).not.toEqual(
    expect.arrayContaining([expect.stringContaining("Want to bring a +1?")]),
  );
});
