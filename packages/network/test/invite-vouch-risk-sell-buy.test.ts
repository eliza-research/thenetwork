import { describe, expect, it } from "vitest";
import { inviteVouchRisk } from "../src/invitation.ts";

describe("inviteVouchRisk sell/buy/scam/spam", () => {
  it("flags commerce and scam language around invites", () => {
    expect(inviteVouchRisk("He is selling invites to people")).toBe(true);
    expect(inviteVouchRisk("She wants to buy an invite from someone")).toBe(true);
    expect(inviteVouchRisk("This smells like a scam invite")).toBe(true);
    expect(inviteVouchRisk("He wants to spam invites everywhere")).toBe(true);
  });
  it("controls: an ordinary vouch stays clean", () => {
    expect(inviteVouchRisk("My friend Maya would love to join")).toBe(false);
  });
});
