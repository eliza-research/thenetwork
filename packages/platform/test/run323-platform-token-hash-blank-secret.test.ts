import { describe, expect, test } from "vitest";
import { tokenHash } from "../src/sessions.ts";

describe("platform-token-hash-blank-secret", () => {
  test("platform-token-hash-blank-secret", () => {
    expect(() => tokenHash("tok", "")).toThrow();
    expect(() => tokenHash("", "secret")).toThrow();
    expect(tokenHash("tok", "secret")).toHaveLength(64);
  });
});
