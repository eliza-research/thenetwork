import { describe, expect, test } from "vitest";
import { inviteReviewCommand } from "../src/invitation.ts";

const ref = "mir_0123456789abcdef0123456789abcdef";

describe("invite review check with a sorry head", () => {
  test("reads a direct check that starts with sorry", () => {
    for (const text of [
      `check invite ${ref}`,
      `CHECK INVITE ${ref.toUpperCase()}`,
      `check invite ${ref}.`,
      `sorry, check invite ${ref}`,
      `sorry! check invite ${ref}`,
      `sorry check invite ${ref}`,
      `I'm sorry, check invite ${ref}`,
      `so sorry, check invite ${ref}`,
      `Sorry, CHECK INVITE ${ref.toUpperCase()}`,
      `sorry, check invite ${ref}.`,
      `sorry, check invite ${ref}!`,
    ]) {
      expect(inviteReviewCommand(text), text).toBe(ref);
    }
  });

  test("keeps quoted, conditional, and non-direct forms unread", () => {
    for (const text of [
      `sorry, she said check invite ${ref}`,
      `sorry, check invite ${ref} please tomorrow`,
      `sorry, check invite ${ref}, if you can`,
      `"sorry, check invite ${ref}"`,
      `sorry, tell them check invite ${ref}`,
      `sorry, maybe check invite ${ref}`,
      `sorry, check my invite`,
      `sorry, is my invite still valid?`,
      `sorry, did my invite go through?`,
    ]) {
      expect(inviteReviewCommand(text), text).toBeUndefined();
    }
  });
});
