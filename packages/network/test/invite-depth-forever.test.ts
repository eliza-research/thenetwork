import { describe, expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("invite depth known forever", () => {
  test("known-forever and like-a-sister phrasing is well-known depth", () => {
    expect(inviteVouchEvidence("Known her forever, 5 years")?.depth).toBe("well");
    expect(inviteVouchEvidence("She is like a sister to me, 5 years")?.depth).toBe("well");
    expect(inviteVouchEvidence("Know her well, 5 years")?.depth).toBe("well");
  });
});
