import { describe, expect, test } from "vitest";
import { isValidSha256Hex } from "../src/model-flywheel.ts";

describe("corp-sha256-prefix", () => {
  test("corp-sha256-prefix", () => {
    expect(isValidSha256Hex("sha256:" + "a".repeat(64))).toBe(true);
    expect(isValidSha256Hex("a".repeat(64))).toBe(true);
    expect(isValidSha256Hex("sha256:abc")).toBe(false);
  });
});
