import { describe, expect, test } from "vitest";
import { allVersionedContactHmacs } from "../src/pacing/compliance.ts";

describe("core-hmac-duplicate-keys", () => {
  test("core-hmac-duplicate-keys", () => {
    { const key = { version: "v1", secret: "s" }; expect(allVersionedContactHmacs("email", "a@example.com", [key, key])).toHaveLength(1); }
    { expect(allVersionedContactHmacs("email", "a@example.com", [{ version: "v1", secret: "s" }, { version: "v2", secret: "s" }])).toHaveLength(2); }
  });
});
