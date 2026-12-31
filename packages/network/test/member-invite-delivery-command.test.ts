import { describe, expect, test } from "vitest";
import { memberInviteDeliveryCommand } from "../service/member-invite-delivery-command.ts";

const token = "A".repeat(43);
const command = (host: string) =>
  memberInviteDeliveryCommand(`SEND INVITE https://${host}/join#invite=${token} TO +12125550142`);

describe("memberInviteDeliveryCommand send-invite host", () => {
  test("a real host name stages the invite", () => {
    expect(command("ntwrk.party")).toMatchObject({ kind: "stage", e164: "+12125550142" });
    expect(command("join.example-site.com")).toMatchObject({ kind: "stage" });
  });

  test("a malformed host name is invalid, not staged", () => {
    for (const host of ["-..-", "-ntwrk.party", "ntwrk-.party", "ntwrk..party", "ntwrk.party-", ".ntwrk.party"]) {
      expect(command(host), host).toEqual({ kind: "invalid" });
    }
  });
});
