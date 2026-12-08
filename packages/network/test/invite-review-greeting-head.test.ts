import { describe, expect, test } from "vitest";
import { inviteReviewCommand } from "../src/invitation.ts";

const ref = "mir_0123456789abcdef0123456789abcdef";

describe("invite review check with a greeting head", () => {
  test("reads a direct check that starts with a greeting", () => {
    for (const text of [
      `check invite ${ref}`,
      `CHECK INVITE ${ref.toUpperCase()}`,
      `check invite ${ref}.`,
      `hey, check invite ${ref}`,
      `hey! check invite ${ref}`,
      `hey check invite ${ref}`,
      `hi, check invite ${ref}`,
      `hi! check invite ${ref}`,
      `hi check invite ${ref}`,
      `hello, check invite ${ref}`,
      `Hey, CHECK INVITE ${ref.toUpperCase()}`,
      `hey, check invite ${ref}.`,
      `hey, check invite ${ref}!`,
    ]) {
      expect(inviteReviewCommand(text), text).toBe(ref);
    }
  });

  test("keeps quoted, conditional, and non-direct forms unread", () => {
    for (const text of [
      `hey, she said check invite ${ref}`,
      `hey, check invite ${ref} please tomorrow`,
      `hey, check invite ${ref}, if you can`,
      `"hey, check invite ${ref}"`,
      `hey, tell them check invite ${ref}`,
      `hey, maybe check invite ${ref}`,
      `hey, check my invite`,
      `hi, is my invite still valid?`,
      `hello, did my invite go through?`,
    ]) {
      expect(inviteReviewCommand(text), text).toBeUndefined();
    }
  });
});
