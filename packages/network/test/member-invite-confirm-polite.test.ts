import { describe, expect, it } from "vitest";
import { memberInviteDeliveryCommand } from "../service/member-invite-delivery-command.ts";

const ref = `mit_${"a".repeat(32)}`;

describe("polite invite confirmation", () => {
  it("reads a polite frame around the confirmation command", () => {
    for (const text of [
      `CONFIRM EXPECTED INVITE ${ref} please`,
      `please CONFIRM EXPECTED INVITE ${ref}`,
      `Confirm expected invite ${ref}, thanks`,
      `CONFIRM EXPECTED INVITE ${ref} thank you.`,
      `pls CONFIRM EXPECTED INVITE ${ref}`,
      `CONFIRM EXPECTED INVITE ${ref} thx`,
    ]) {
      expect(memberInviteDeliveryCommand(text), text).toEqual({ kind: "confirm", reference: ref });
    }
  });

  it("keeps quoted, conditional, and extra-word forms unread as confirmation", () => {
    for (const text of [
      `"CONFIRM EXPECTED INVITE ${ref} please"`,
      `if ok CONFIRM EXPECTED INVITE ${ref} please`,
      `CONFIRM EXPECTED INVITE ${ref} please send it twice`,
      `do not CONFIRM EXPECTED INVITE ${ref} please`,
    ]) {
      expect(memberInviteDeliveryCommand(text)?.kind, text).not.toBe("confirm");
    }
    expect(memberInviteDeliveryCommand(`CONFIRM EXPECTED INVITE ${ref}`)).toEqual({ kind: "confirm", reference: ref });
  });
});
