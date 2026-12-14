import { describe, expect, test } from "vitest";
import { memberInviteDeliveryCommand } from "../service/member-invite-delivery-command.ts";
describe("memberInviteDeliveryCommand punctuation", () => {
  test("a trailing comma does not void confirm or decline", () => {
    const ref = "mit_" + "a".repeat(32);
    expect(memberInviteDeliveryCommand(`CONFIRM EXPECTED INVITE ${ref},`)).toEqual({ kind: "confirm", reference: ref });
    expect(memberInviteDeliveryCommand("DECLINE INVITE,")).toEqual({ kind: "decline" });
  });
});
