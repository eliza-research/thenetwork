import { describe, expect, test } from "vitest";
import { channelFactory } from "../service/channel-factory.ts";

const clock = { now: () => 0 } as never;
const rt = { app: { id: "ntwrk" }, city: "nyc" } as never;

describe("channelFactory env", () => {
  test("eliza_cloud without its origin and secret is refused by name", () => {
    const factory = channelFactory("eliza_cloud", clock, {})!;
    expect(() => factory(null as never, rt)).toThrow(/NETWORK_CLOUD_DELIVERY_ORIGIN/);
    expect(() => factory(null as never, rt)).toThrow(/SERVICE_TURN_SECRET/);
  });
  test("blooio without its api key and sender line is refused by name", () => {
    const factory = channelFactory("blooio", clock, {})!;
    expect(() => factory(null as never, rt)).toThrow(/BLOOIO_API_KEY/);
    expect(() => factory(null as never, rt)).toThrow(/BLOOIO_FROM/);
  });
  test("dry-run still has no factory", () => {
    expect(channelFactory("dry-run", clock, {})).toBeUndefined();
  });
});
