import { describe, expect, test } from "vitest";
import { profileShareCommand } from "../service/service.ts";

describe("signed SHARE / UNSHARE answer", () => {
  test("reads a direct answer that ends with a signature", () => {
    for (const text of [
      "SHARE",
      "share",
      "SHARE!",
      "UNSHARE",
      "unshare",
      "share - Alice",
      "SHARE - Alice",
      "Share — Alice",
      "share – Alice",
      "share - Alice Smith",
      "share. - Alice",
      "share - Alice.",
      "  share - Alice  ",
      "unshare - Alice",
      "share - René",
      "SHARE - Mary-Jane",
      "UNSHARE — Alice Smith",
    ]) {
      expect(profileShareCommand(text), text).toBe(text.toLowerCase().includes("unshare") ? "unshare" : "share");
    }
  });

  test("keeps quoted, conditional, object, and unsigned-tail forms unread", () => {
    for (const text of [
      "share my number - Alice",
      "she said share - Alice",
      "share if you can - Alice",
      "\"share - Alice\"",
      "share tomorrow - Alice",
      "share - alice",
      "share - tomorrow",
      "share - Alice?",
      "share - Alice if it rains",
      "Share — If Necessary",
      "Share — Unless Necessary",
      "Share — Later",
      "Unshare — Tomorrow",
      "please share",
      "thanks, share",
      "hey, share",
      "oops, share",
      "sorry, share",
    ]) {
      expect(profileShareCommand(text), text).toBeUndefined();
    }
  });
});
