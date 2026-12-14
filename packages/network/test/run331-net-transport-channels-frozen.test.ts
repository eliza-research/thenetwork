import { describe, expect, test } from "vitest";
import { DEFAULT_FAILOVER_ORDER, TRANSPORT_CHANNELS } from "../src/transport/types.ts";

describe("net-transport-channels-frozen", () => {
  test("net-transport-channels-frozen", () => {
    expect(Object.isFrozen(TRANSPORT_CHANNELS)).toBe(true); expect(Object.isFrozen(DEFAULT_FAILOVER_ORDER)).toBe(true);
    expect(TRANSPORT_CHANNELS[0]).toBe("blooio"); expect(DEFAULT_FAILOVER_ORDER.at(-1)).toBe("web_email");
  });
});
