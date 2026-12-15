import { describe, expect, test } from "vitest";
import { versionedContactHmac } from "../src/pacing/compliance.ts";

describe("core-contact-hmac-padded-secret", () => {
  test("core-contact-hmac-padded-secret", () => {
    { expect(versionedContactHmac("email", "a@b.com", { version: "v1", secret: " abc " })).toBe(versionedContactHmac("email", "a@b.com", { version: "v1", secret: "abc" })); }
    { expect(versionedContactHmac("email", "a@b.com", { version: "v1", secret: "abc" })).not.toBe(versionedContactHmac("email", "a@b.com", { version: "v1", secret: "abd" })); expect(versionedContactHmac("email", "a@b.com", { version: "v1", secret: "  " })).toBeNull(); }
  });
});
