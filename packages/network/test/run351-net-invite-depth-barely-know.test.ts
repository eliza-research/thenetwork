import { describe, expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("net-invite-depth-barely-know", () => {
  test("net-invite-depth-barely-know", () => {
    expect(inviteVouchEvidence("known her two years, I barely know her")?.depth).toBe("somewhat");
    expect(inviteVouchEvidence("known her two years, I hardly know him")?.depth).toBe("somewhat");
    expect(inviteVouchEvidence("known her two years, we are close")?.depth).toBe("well");
    expect(inviteVouchEvidence("known her two years, I barely know Sarah")?.depth).toBe("somewhat");
    expect(inviteVouchEvidence("known her two years, I hardly know Sarah")?.depth).toBe("somewhat");
  });
});
