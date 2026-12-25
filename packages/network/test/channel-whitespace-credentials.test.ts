import { describe, expect, test } from "vitest";
import { configuredChannel } from "../service/line-staff-boot.ts";

describe("configuredChannel credentials", () => {
  test("a whitespace-only Blooio key or line refuses the start", () => {
    expect(() => configuredChannel(
      { NETWORK_CHANNEL: "blooio", BLOOIO_API_KEY: "   ", BLOOIO_FROM: "+15551234567" }, [],
    )).toThrow(/needs BLOOIO_API_KEY and BLOOIO_FROM/);
    expect(() => configuredChannel(
      { NETWORK_CHANNEL: "blooio", BLOOIO_API_KEY: "key", BLOOIO_FROM: " ", BLOOIO_FROM_NUMBER: "\t" }, [],
    )).toThrow(/needs BLOOIO_API_KEY and BLOOIO_FROM/);
  });

  test("a whitespace-only cloud origin or turn secret refuses the start", () => {
    const base = { NETWORK_CHANNEL: "eliza_cloud", BLOOIO_FROM: "+15551234567" };
    expect(() => configuredChannel(
      { ...base, NETWORK_CLOUD_DELIVERY_ORIGIN: "  ", SERVICE_TURN_SECRET: "x".repeat(64) }, [],
    )).toThrow(/needs NETWORK_CLOUD_DELIVERY_ORIGIN/);
    expect(() => configuredChannel(
      { ...base, NETWORK_CLOUD_DELIVERY_ORIGIN: "https://example.com", SERVICE_TURN_SECRET: " ".repeat(64) }, [],
    )).toThrow(/needs NETWORK_CLOUD_DELIVERY_ORIGIN/);
  });

  test("real credentials still configure the channel", () => {
    expect(configuredChannel(
      { NETWORK_CHANNEL: "blooio", BLOOIO_API_KEY: "key", BLOOIO_FROM: "+15551234567" }, [],
    )).toBe("blooio");
  });
});
