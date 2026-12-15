import { describe, expect, test } from "vitest";
import { ALL_JOURNEY_CHANNELS, IN_NETWORK_CHANNELS } from "../src/journeys/channels.ts";

describe("sim-journey-channels-frozen", () => {
  test("sim-journey-channels-frozen", () => {
    { expect(Object.isFrozen(IN_NETWORK_CHANNELS)).toBe(true); expect(Object.isFrozen(ALL_JOURNEY_CHANNELS)).toBe(true); expect([...IN_NETWORK_CHANNELS]).toContain("warm_email"); }
    { expect(IN_NETWORK_CHANNELS.length).toBe(4); expect(ALL_JOURNEY_CHANNELS).toBe(IN_NETWORK_CHANNELS); }
  });
});
