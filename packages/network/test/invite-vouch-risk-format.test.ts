import { describe, expect, it } from "vitest";
import { inviteVouchRisk } from "../src/invitation.ts";

describe("inviteVouchRisk format characters", () => {
  it("sees risk words split by invisible format characters", () => {
    expect(inviteVouchRisk("I will pay cash for an invite")).toBe(true);
    expect(inviteVouchRisk("I will pay ca\u200bsh for an invite")).toBe(true);
    expect(inviteVouchRisk("meet stran\u200cgers online")).toBe(true);
    expect(inviteVouchRisk("a dep\ufeffosit first")).toBe(true);
    expect(inviteVouchRisk("my coworker from the office")).toBe(false);
  });
});
