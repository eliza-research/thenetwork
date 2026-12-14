import { describe, expect, test } from "vitest";
import { DEFAULT_FAILOVER_ORDER, TRANSPORT_CHANNELS } from "../src/transport/types.ts";

describe("transport channels/failover", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(TRANSPORT_CHANNELS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_FAILOVER_ORDER)).toBe(true);
  });
});
