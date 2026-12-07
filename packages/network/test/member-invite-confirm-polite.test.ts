import { describe, expect, test } from "vitest";
import { memberInviteDeliveryCommand } from "../service/member-invite-delivery-command.ts";

// spec/expectedMemberInvitation.md, "Send an invitation that the recipient expects"
describe("expected invitation confirm command", () => {
  const reference = `mit_${"a".repeat(32)}`;
  const confirmed = { kind: "confirm", reference };

  test("a polite CONFIRM EXPECTED INVITE still confirms the invitation", () => {
    expect(memberInviteDeliveryCommand(`CONFIRM EXPECTED INVITE ${reference}`)).toEqual(confirmed);
    expect(memberInviteDeliveryCommand(`please confirm expected invite ${reference}`)).toEqual(confirmed);
    expect(memberInviteDeliveryCommand(`Please, CONFIRM EXPECTED INVITE ${reference}, thanks!`)).toEqual(confirmed);
    expect(memberInviteDeliveryCommand(`confirm expected invite ${reference} please`)).toEqual(confirmed);
    expect(memberInviteDeliveryCommand(`thank you so much, confirm expected invite ${reference}`)).toEqual(confirmed);
    expect(memberInviteDeliveryCommand(`pls confirm expected invite ${reference}`)).toEqual(confirmed);
    expect(memberInviteDeliveryCommand(`CONFIRM EXPECTED INVITE ${reference} thx`)).toEqual(confirmed);
  });

  test("a quote, a condition or extra words do not confirm", () => {
    expect(memberInviteDeliveryCommand(`she said confirm expected invite ${reference} please`)).toBeUndefined();
    expect(memberInviteDeliveryCommand(`if I confirm expected invite ${reference} please`)).toBeUndefined();
    expect(memberInviteDeliveryCommand(`CONFIRM EXPECTED INVITE ${reference} please tomorrow`)).toEqual({ kind: "invalid" });
    expect(memberInviteDeliveryCommand(`CONFIRM EXPECTED INVITE ${reference} please?`)).toEqual({ kind: "invalid" });
    expect(memberInviteDeliveryCommand(`don't confirm expected invite ${reference}`)).toBeUndefined();
  });
});
