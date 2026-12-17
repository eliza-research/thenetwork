import { describe, expect, it } from "vitest";
import { memberInviteDeliveryCommand } from "../service/member-invite-delivery-command.ts";

describe("member invite delivery command punctuation", () => {
  it("reads a question-marked confirm or decline like the bare command", () => {
    const reference = `mit_${"a".repeat(32)}`;
    expect(memberInviteDeliveryCommand(`confirm expected invite ${reference}?`))
      .toEqual({ kind: "confirm", reference });
    expect(memberInviteDeliveryCommand("decline invite?")).toEqual({ kind: "decline" });
    expect(memberInviteDeliveryCommand("decline invite.")).toEqual({ kind: "decline" });
    expect(memberInviteDeliveryCommand("decline invite now?")).toEqual({ kind: "invalid" });
  });
});
