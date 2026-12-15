import { describe, expect, test } from "vitest";
import { isEntityId } from "../src/match/profile.ts";

describe("eng-entity-id-blank", () => {
  test("eng-entity-id-blank", () => {
    expect(isEntityId("   ")).toBe(false);
    expect(isEntityId("")).toBe(false);
    expect(isEntityId("m1")).toBe(true);
  });
});
