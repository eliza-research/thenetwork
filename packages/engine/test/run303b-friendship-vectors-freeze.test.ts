import { describe, expect, test } from "vitest";
import { friendshipVectors } from "../src/packs/friendship/vectors.ts";

describe("friendship vectors freeze", () => {
  test("the pack vectors object is frozen", () => {
    expect(Object.isFrozen(friendshipVectors)).toBe(true);
    expect(() => (friendshipVectors as { memberships: unknown }).memberships = () => []).toThrow();
    expect(typeof friendshipVectors.memberships).toBe("function");
  });
});
