import { describe, expect, test } from "vitest";
import { inviteVouchRisk } from "../src/invitation.ts";

describe("net-invite-risk-zero-width", () => {
  test("net-invite-risk-zero-width", () => {
    expect(inviteVouchRisk("pay\u200bment for the invite")).toBe(true);
    expect(inviteVouchRisk("payment for the invite")).toBe(true);
    expect(inviteVouchRisk("we met at chess club")).toBe(false);
  });
});
