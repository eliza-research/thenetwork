import { describe, expect, test } from "vitest";
import { inviteVouchRisk } from "../src/invitation.ts";

describe("inviteVouchRisk payment rails", () => {
  test("crypto and gift card language flags", () => {
    expect(inviteVouchRisk("he will send crypto for the invite")).toBe(true);
    expect(inviteVouchRisk("she wants a gift card first")).toBe(true);
    expect(inviteVouchRisk("pay by wire transfer")).toBe(true);
    expect(inviteVouchRisk("she is my sister, known her for years")).toBe(false);
  });
});
