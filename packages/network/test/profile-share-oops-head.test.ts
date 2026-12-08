import { describe, expect, test } from "vitest";
import { profileShareCommand } from "../service/service.ts";

describe("oops-headed SHARE / UNSHARE answer", () => {
  test("reads a direct answer that starts with oops", () => {
    for (const text of [
      "SHARE",
      "share",
      "SHARE!",
      "UNSHARE",
      "unshare",
      "oops, SHARE",
      "oops SHARE",
      "oops! SHARE",
      "oops. SHARE",
      "Oops, SHARE",
      "oops, share",
      "oops, SHARE!",
      "oops, SHARE.",
      "oops — SHARE",
      "oops, UNSHARE",
      "oops UNSHARE",
      "oops! UNSHARE",
      "oops. UNSHARE",
      "Oops, UNSHARE",
    ]) {
      expect(profileShareCommand(text), text).toBe(text.toLowerCase().includes("unshare") ? "unshare" : "share");
    }
  });

  test("keeps quoted, conditional, object, and other-head forms unread", () => {
    for (const text of [
      "oops, share my photos",
      "oops, share this photo",
      "oops, she said share",
      "oops, share if you can",
      "\"oops, SHARE\"",
      "oops, SHARE tomorrow",
      "oops, share my number",
      "oops, please SHARE",
      "oops, oops, SHARE",
      "oopsie, SHARE",
      "oops",
      "thanks, SHARE",
      "please SHARE",
      "hey, SHARE",
      "sorry, SHARE",
    ]) {
      expect(profileShareCommand(text), text).toBeUndefined();
    }
  });
});
