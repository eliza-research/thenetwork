import { describe, expect, test } from "vitest";
import { ALL_JOURNEY_CHANNELS, IN_NETWORK_CHANNELS } from "../src/journeys/channels.ts";

describe("journey channels", () => {
  test("cannot be mutated through the export", () => {
    expect(IN_NETWORK_CHANNELS).toContain("imessage_sms");
    expect(ALL_JOURNEY_CHANNELS.length).toBeGreaterThan(IN_NETWORK_CHANNELS.length);
    expect(Object.isFrozen(IN_NETWORK_CHANNELS)).toBe(true);
    expect(Object.isFrozen(ALL_JOURNEY_CHANNELS)).toBe(true);
    expect(() => (IN_NETWORK_CHANNELS as unknown as string[]).push("x")).toThrow(TypeError);
    expect(() => (ALL_JOURNEY_CHANNELS as unknown as string[]).splice(0, 1)).toThrow(TypeError);
  });
});
