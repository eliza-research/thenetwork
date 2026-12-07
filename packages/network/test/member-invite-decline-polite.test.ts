import { describe, expect, test } from "vitest";
import { memberInviteDeliveryCommand } from "../service/member-invite-delivery-command.ts";

// spec/expectedMemberInvitation.md, "Decline, suppression and expiry end the invitation"
describe("member invite decline", () => {
  test("a polite decline still declines the invitation", () => {
    for (const text of [
      "DECLINE INVITE",
      "Decline invite.",
      "decline invite please",
      "please decline invite",
      "Decline invite, thanks",
      "thanks, decline invite",
      "please decline invite please!",
    ]) {
      expect(memberInviteDeliveryCommand(text), text).toEqual({ kind: "decline" });
    }
  });

  test("a quote, a condition or extra words do not decline", () => {
    for (const text of [
      "she said decline invite",
      "if I decline invite I'll tell you",
      "don't decline invite",
      "decline invite now",
      "please decline the invite for her",
    ]) {
      expect(memberInviteDeliveryCommand(text)?.kind, text).not.toBe("decline");
    }
  });
});
