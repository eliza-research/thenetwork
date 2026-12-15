import { describe, expect, test } from "vitest";
import { inviteVouchRisk } from "../src/invitation.ts";

describe("net-invite-risk-crypto", () => {
  test("net-invite-risk-crypto", () => {
    expect(inviteVouchRisk("invite my friend, he sends crypto first")).toBe(true);
    expect(inviteVouchRisk("invite my friend, she pays with gift cards")).toBe(true);
    expect(inviteVouchRisk("invite my friend Ana from work")).toBe(false);
  });
});
