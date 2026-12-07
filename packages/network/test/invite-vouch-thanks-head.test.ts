import { describe, expect, test } from "vitest";
import { directInviteVouch, memberInvitationLink, type MemberInviteRequest } from "../src/invitation.ts";
import { Mini } from "./mini.ts";

describe("direct invite vouch thanks frame", () => {
  test("a thanks-headed or thanks-tailed direct vouch starts the invite draft", async () => {
    for (const [text, firstName, relationship] of [
      ["thanks, invite my friend Maya", "Maya", "friend"],
      ["thanks,invite my friend Maya", "Maya", "friend"],
      ["thx, invite my friend Maya", "Maya", "friend"],
      ["ty, invite my friend Maya", "Maya", "friend"],
      ["invite my friend Maya, thx", "Maya", "friend"],
      ["thank you, invite my friend Maya", "Maya", "friend"],
      ["thanks so much, invite my colleague Alex", "Alex", "coworker"],
      ["thank you very much, invite my roommate Sam", "Sam", "roommate"],
      ["thanks a lot, can you invite my friend Maya?", "Maya", "friend"],
      ["thanks, send me an invite link for my friend Maya", "Maya", "friend"],
      ["invite my friend Maya, thanks", "Maya", "friend"],
      ["invite my friend Maya thanks", "Maya", "friend"],
      ["invite my friend Maya to the network, thank you", "Maya", "friend"],
      ["my friend Maya, can you invite them, thanks", "Maya", "friend"],
    ] as const) {
      expect(directInviteVouch(text), text).toEqual({ firstName, relationship });
    }
    const requests: MemberInviteRequest[] = [];
    const w = new Mini([{ id: "rae", name: "Rae Kim", age: 30 }], {
      memberInviteTurnAllowed: () => true,
      issueMemberInvite: request => {
        requests.push(request);
        return { status: "issued", url: memberInvitationLink({ id: "ntwrk", domain: "ntwrk.party" }, "A".repeat(43)) };
      },
    });
    await w.onboard("rae");
    await w.say("rae", "thanks, invite my friend Maya");
    expect(w.to("rae").some(message => /How long and how well have you known Maya/.test(message.body))).toBe(true);
    await w.say("rae", "2 years, well");
    await w.say("rae", "CONFIRM INVITE");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ inviterId: "rae", firstName: "Maya", relationship: "friend", durationMonths: 24, depth: "well", disposition: "issue" });
  });

  test("phrases that are not a direct vouch stay unread", () => {
    for (const indirect of [
      "no thanks, invite my friend Maya",
      "thanks for inviting my friend Maya",
      "thanks, don't invite my friend Maya",
      "she said thanks, invite my friend Maya",
      "thanks, should I invite my friend Maya?",
      "if you can, thanks, invite my friend Maya",
      "thanks, invite my friend Maya if she wants",
      "invite my friend Maya, never mind, thanks",
      "my friend Maya would love this, thanks",
      "haha thanks, invite my friend Maya",
    ]) {
      expect(directInviteVouch(indirect), indirect).toBeUndefined();
    }
  });
});
