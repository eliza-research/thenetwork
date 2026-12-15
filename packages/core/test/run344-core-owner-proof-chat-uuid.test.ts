import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("core-owner-proof-chat-uuid", () => {
  test("core-owner-proof-chat-uuid", () => {
    { const source = readFileSync(new URL("../src/svc/profile-review-owner.ts", import.meta.url), "utf8"); expect(source).toContain("!uuid(v.chatId.slice(9))"); }
    { expect(source).toContain("parseProfileReviewOwnerProof"); }
  });
});
