import { describe, expect, test } from "vitest";
import { RELAY_ROLE_SHARES } from "../src/apps/slop/relay.ts";

describe("sim-relay-role-shares-freeze", () => {
  test("sim-relay-role-shares-freeze", () => {
    expect(Object.isFrozen(RELAY_ROLE_SHARES)).toBe(true); expect(() => { (RELAY_ROLE_SHARES as Record<string, number>).contactFisher = 1; }).toThrow();
    expect(RELAY_ROLE_SHARES).toEqual({ contactFisher: 0.03, ratingProber: 0.03 });
  });
});
