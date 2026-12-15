import { describe, expect, test } from "vitest";
import { inviteVouchRisk } from "../src/invitation.ts";

describe("net-invite-risk-payment-rails", () => {
  test("net-invite-risk-payment-rails", () => {
    expect(inviteVouchRisk("send the venmo and I will invite you")).toBe(true);
    expect(inviteVouchRisk("a gift card for an invite")).toBe(true);
    expect(inviteVouchRisk("my friend Ana would love this")).toBe(false);
  });
});
