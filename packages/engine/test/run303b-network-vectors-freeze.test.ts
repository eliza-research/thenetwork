import { describe, expect, test } from "vitest";
import { networkVectors } from "../src/packs/network/vectors.ts";

describe("network vectors freeze", () => {
  test("the pack vectors object and pack classes are frozen", () => {
    expect(Object.isFrozen(networkVectors)).toBe(true);
    expect(Object.isFrozen(networkVectors.packClasses)).toBe(true);
    expect(() => (networkVectors as { memberships: unknown }).memberships = () => []).toThrow();
    expect(typeof networkVectors.memberships).toBe("function");
  });
});
