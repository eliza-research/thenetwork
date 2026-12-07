import { expect, test } from "vitest";
import { memberInvitationLink, type MemberInviteRequest } from "../src/invitation.ts";
import { parseBringAFriendCommand } from "../src/network.ts";
import { Mini } from "./mini.ts";

test("a bring-a-friend command with a lowercase first name starts the same invite draft", async () => {
  expect(parseBringAFriendCommand("can i bring my friend maya?")).toEqual({ friendName: "Maya", relationship: "friend" });
  expect(parseBringAFriendCommand("bring my coworker alex")).toEqual({ friendName: "Alex", relationship: "coworker" });
  expect(parseBringAFriendCommand("+1 maya")).toEqual({ friendName: "Maya", relationship: "friend" });
  expect(parseBringAFriendCommand("bring my friend maya thx")).toEqual({ friendName: "Maya", relationship: "friend" });
  expect(parseBringAFriendCommand("thx, bring my friend maya")).toEqual({ friendName: "Maya", relationship: "friend" });
  expect(parseBringAFriendCommand("can i bring my friend thx?")).toEqual({});
  expect(parseBringAFriendCommand("can i bring my friend please?")).toEqual({});
  expect(parseBringAFriendCommand("can i bring my friend tomorrow?")).toEqual({});
  expect(parseBringAFriendCommand("don't bring my friend maya")).toBeUndefined();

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
  await w.say("adult", "can i bring my friend maya?");
  expect(w.to("adult").some(m => /\+1 invite link for Maya/.test(m.body) && /how long and how well/.test(m.body))).toBe(true);
  await w.say("adult", "2 years, well");
  await w.say("adult", "CONFIRM INVITE");
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ inviterId: "adult", firstName: "Maya", relationship: "friend" });
});
