import { describe, expect, test } from "vitest";
import { memberInviteDeliveryCommand } from "../service/member-invite-delivery-command.ts";

const reference = `mit_${"a".repeat(32)}`;
const link = `https://example.com/join#invite=${"A".repeat(43)}`;

describe("member invite delivery commands with a trailing please", () => {
  test("confirm and decline read with please, like the bare commands", () => {
    expect(memberInviteDeliveryCommand(`CONFIRM EXPECTED INVITE ${reference} please`)).toEqual({ kind: "confirm", reference });
    expect(memberInviteDeliveryCommand("decline invite please")).toEqual({ kind: "decline" });
    expect(memberInviteDeliveryCommand("decline invite please!")).toEqual({ kind: "decline" });
  });

  test("a send request reads with please, and a bare command is unchanged", () => {
    expect(memberInviteDeliveryCommand(`send invite ${link} to +1 212-555-0102 please`)).toEqual({ kind: "stage", link, e164: "+12125550102" });
    expect(memberInviteDeliveryCommand("decline invite")).toEqual({ kind: "decline" });
    expect(memberInviteDeliveryCommand("decline invite please please")).toEqual({ kind: "invalid" });
  });
});
