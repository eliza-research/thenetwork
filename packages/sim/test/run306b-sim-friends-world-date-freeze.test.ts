import { describe, expect, test } from "vitest";
import { FRIENDS_WORLD_DATE } from "../src/apps/friends/persona.ts";

describe("friends world date", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(FRIENDS_WORLD_DATE)).toBe(true);
  });
});
