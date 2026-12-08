import { describe, expect, test } from "vitest";
import { inviteReviewCommand } from "../src/invitation.ts";

const ref = "mir_0123456789abcdef0123456789abcdef";

describe("invite review check with a thanks head", () => {
  test("reads a direct check with a thanks head", () => {
    for (const text of [
      `thanks, CHECK INVITE ${ref}`,
      `thanks! check invite ${ref}`,
      `thanks check invite ${ref}`,
      `thank you, check invite ${ref}`,
      `Thank you, CHECK INVITE ${ref.toUpperCase()}`,
      `thanks so much, check invite ${ref}`,
      `thank you very much, check invite ${ref}`,
      `thank you a lot, check invite ${ref}`,
      `thx, check invite ${ref}`,
      `thanks, check invite ${ref}.`,
      `thanks, check invite ${ref}!`,
    ]) {
      expect(inviteReviewCommand(text), text).toBe(ref);
    }
  });

  test("keeps quoted, conditional, and question forms unread", () => {
    for (const text of [
      `thanks, she said check invite ${ref}`,
      `thanks, check invite ${ref} please tomorrow`,
      `thanks, check invite ${ref}, if you can`,
      `"thanks, check invite ${ref}"`,
      `thanks, tell them check invite ${ref}`,
      `thanks, maybe check invite ${ref}`,
      `thanks, check invite ${ref}?`,
      `thanks for the update, check invite ${ref}`,
    ]) {
      expect(inviteReviewCommand(text), text).toBeUndefined();
    }
  });
});
