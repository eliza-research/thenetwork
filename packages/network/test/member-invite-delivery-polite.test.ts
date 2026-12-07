import { describe, expect, test } from "vitest";
import { memberInviteDeliveryCommand } from "../service/member-invite-delivery-command.ts";

// spec/expectedMemberInvitation.md, "Send an invitation that the recipient expects"
describe("expected invitation staging command", () => {
  const link = `https://friends.help/join#invite=${"a".repeat(43)}`;
  const phone = "+1 415 555 0132";
  const staged = { kind: "stage", link, e164: "+14155550132" };

  test("a polite SEND INVITE still stages the invitation", () => {
    expect(memberInviteDeliveryCommand(`SEND INVITE ${link} TO ${phone}`)).toEqual(staged);
    expect(memberInviteDeliveryCommand(`SEND INVITE ${link} TO ${phone} please`)).toEqual(staged);
    expect(memberInviteDeliveryCommand(`please send invite ${link} to ${phone}`)).toEqual(staged);
    expect(memberInviteDeliveryCommand(`Please, SEND INVITE ${link} TO ${phone}, thanks!`)).toEqual(staged);
    expect(memberInviteDeliveryCommand(`thank you so much, send invite ${link} to ${phone}`)).toEqual(staged);
    expect(memberInviteDeliveryCommand(`pls send invite ${link} to ${phone}`)).toEqual(staged);
    expect(memberInviteDeliveryCommand(`SEND INVITE ${link} TO ${phone} thx`)).toEqual(staged);
  });

  test("a quote, a condition or extra words do not stage", () => {
    expect(memberInviteDeliveryCommand(`she said send invite ${link} to ${phone} please`)).toBeUndefined();
    expect(memberInviteDeliveryCommand(`if I send invite ${link} to ${phone} please`)).toBeUndefined();
    expect(memberInviteDeliveryCommand(`SEND INVITE ${link} TO ${phone} please tomorrow`)).toEqual({ kind: "invalid" });
    expect(memberInviteDeliveryCommand(`SEND INVITE ${link} TO ${phone} please?`)).toEqual({ kind: "invalid" });
  });
});
