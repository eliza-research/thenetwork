import { describe, expect, test } from "vitest";
import { memberInviteDeliveryCommand } from "../service/member-invite-delivery-command.ts";

const token = "A".repeat(43);

describe("member invite delivery link case", () => {
  test("an upper-case scheme and host read as the issued link", () => {
    expect(memberInviteDeliveryCommand(`SEND INVITE HTTPS://SLOP.DATE/join#invite=${token} TO 212-555-0101`))
      .toEqual({ kind: "stage", link: `https://slop.date/join#invite=${token}`, e164: "+12125550101" });
    expect(memberInviteDeliveryCommand(`send invite https://Slop.Date./join#invite=${token} to 212-555-0101`))
      .toEqual({ kind: "stage", link: `https://slop.date/join#invite=${token}`, e164: "+12125550101" });
  });

  test("the path and token keep their case, and a malformed host is invalid", () => {
    expect(memberInviteDeliveryCommand(`SEND INVITE https://slop.date/SKILL.md#invite=${token} TO 212-555-0101`))
      .toMatchObject({ kind: "stage", link: `https://slop.date/SKILL.md#invite=${token}` });
    expect(memberInviteDeliveryCommand(`SEND INVITE https://-slop..date/join#invite=${token} TO 212-555-0101`))
      .toEqual({ kind: "invalid" });
    expect(memberInviteDeliveryCommand(`SEND INVITE https://slop-.date/join#invite=${token} TO 212-555-0101`))
      .toEqual({ kind: "invalid" });
  });
});
