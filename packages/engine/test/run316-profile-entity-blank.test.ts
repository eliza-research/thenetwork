import { describe, expect, test } from "vitest";
import { isEntityId } from "../src/match/profile.ts";

describe("profile-entity-blank", () => {
  test("profile-entity-blank", () => {
    expect(isEntityId("   ")).toBe(false);
    expect(isEntityId("seat:1")).toBe(true);
  });
});
