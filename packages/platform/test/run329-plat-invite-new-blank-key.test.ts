import { describe, expect, test } from "vitest";
import { newMemberInvitation } from "../src/invite-links.ts";

describe("plat-invite-new-blank-key", () => {
  test("plat-invite-new-blank-key", () => {
    expect(() => newMemberInvitation("  ", "ntwrk" as never)).toThrow();
    const invite = newMemberInvitation("secret-key", "ntwrk" as never); expect(invite.token).toMatch(/^[A-Za-z0-9_-]{43}$/); expect(invite.tokenHash).toMatch(/^[0-9a-f]{64}$/);
  });
});
