import { describe, expect, test } from "vitest";
import { normalizeContactValue, versionedContactHmac } from "../src/pacing/compliance.ts";

describe("normalizeContactValue for handles with colons", () => {
  test("a colon cannot forge another platform/handle pair", () => {
    expect(normalizeContactValue("handle", "b:c", "a")).toBeNull();
    expect(normalizeContactValue("handle", "c", "a:b")).toBeNull();
    expect(normalizeContactValue("handle", "a:b")).toBeNull();
  });
  test("ordinary handles normalise as before", () => {
    expect(normalizeContactValue("handle", "@Person", "Instagram")).toBe("instagram:person");
    expect(normalizeContactValue("handle", "@Person")).toBe("person");
  });
  test("a forged pair gets no suppression hash", () => {
    const key = { version: "v1", secret: "first-secret-key-at-least-32-bytes-long!" };
    expect(versionedContactHmac("handle", "b:c", key, "a")).toBeNull();
    expect(versionedContactHmac("handle", "c", key, "a")).not.toBeNull();
  });
});
