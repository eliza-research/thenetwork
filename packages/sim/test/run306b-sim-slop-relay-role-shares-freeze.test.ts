import { describe, expect, test } from "vitest";
import { RELAY_ROLE_SHARES } from "../src/apps/slop/relay.ts";

describe("slop relay role shares", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(RELAY_ROLE_SHARES)).toBe(true);
  });
});
