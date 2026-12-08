import { describe, expect, test } from "vitest";
import { profileShareCommand } from "../service/service.ts";

describe("greeting-headed SHARE / UNSHARE answer", () => {
  test("reads a direct answer that starts with a greeting", () => {
    for (const text of [
      "SHARE",
      "share",
      "SHARE!",
      "UNSHARE",
      "unshare",
      "hey, SHARE",
      "hey SHARE",
      "hey! SHARE",
      "hi, SHARE",
      "hi SHARE",
      "hi! SHARE",
      "hello, SHARE",
      "hello SHARE",
      "hello. SHARE",
      "Hey, SHARE",
      "hey, share",
      "hey, SHARE!",
      "hey, SHARE.",
      "hey, UNSHARE",
      "hi, UNSHARE",
      "hello, UNSHARE",
    ]) {
      expect(profileShareCommand(text), text).toBe(text.toLowerCase().includes("unshare") ? "unshare" : "share");
    }
  });

  test("keeps quoted, conditional, object, and other-head forms unread", () => {
    for (const text of [
      "hey, share my photos",
      "hey, share this photo",
      "hey, she said share",
      "hey, share if you can",
      "\"hey, SHARE\"",
      "hey, SHARE tomorrow",
      "hey, share my number",
      "thanks, SHARE",
      "please SHARE",
      "oops, SHARE",
      "sorry, SHARE",
    ]) {
      expect(profileShareCommand(text), text).toBeUndefined();
    }
  });
});
