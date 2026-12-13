import { describe, expect, test } from "vitest";
import { memberInviteDeliveryCommand } from "../service/member-invite-delivery-command.ts";

const ref = `mit_${"a".repeat(32)}`;

describe("member invite non-breaking spaces", () => {
  test("a copied invite command whose spaces became non-breaking still reads", () => {
    expect(memberInviteDeliveryCommand(`CONFIRM\u00a0EXPECTED\u00a0INVITE\u00a0${ref}`))
      .toEqual({ kind: "confirm", reference: ref });
    expect(memberInviteDeliveryCommand("DECLINE\u202fINVITE")).toEqual({ kind: "decline" });
    expect(memberInviteDeliveryCommand("DECLINE INVITE")).toEqual({ kind: "decline" });
  });
});
