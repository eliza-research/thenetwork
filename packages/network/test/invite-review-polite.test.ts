import { describe, expect, test } from "vitest";
import { inviteReviewCommand } from "../src/invitation.ts";

const ref = "mir_0123456789abcdef0123456789abcdef";

describe("invite review check with a polite frame", () => {
  test("reads a direct check that adds please or thanks", () => {
    for (const text of [
      `CHECK INVITE ${ref}`,
      `CHECK INVITE ${ref}.`,
      `CHECK INVITE ${ref} please`,
      `Check invite ${ref}, please.`,
      `please check invite ${ref}`,
      `CHECK INVITE ${ref}, thanks!`,
      `check invite ${ref} thank you`,
      `pls check invite ${ref}`,
      `check invite ${ref} thx`,
    ]) {
      expect(inviteReviewCommand(text), text).toBe(ref);
    }
  });

  test("keeps quoted, conditional, and question forms unread", () => {
    for (const text of [
      `she said check invite ${ref} please`,
      `if approved, check invite ${ref} please`,
      `CHECK INVITE ${ref} please?`,
      `CHECK INVITE ${ref}?`,
      `CHECK INVITE ${ref}..`,
      `check invite ${ref} tomorrow please`,
    ]) {
      expect(inviteReviewCommand(text), text).toBeUndefined();
    }
  });
});
