import { describe, expect, test } from "vitest";
import { SimChannel } from "../src/channel.ts"; import { SimClock } from "@thenetwork/core";

describe("sim-channel-failure-rate-range", () => {
  test("sim-channel-failure-rate-range", () => {
    expect(() => new SimChannel(new SimClock(0), { failureRate: NaN })).toThrow(RangeError);
    expect(() => new SimChannel(new SimClock(0), { failureRate: 1.5 })).toThrow(RangeError);
    expect(new SimChannel(new SimClock(0), { failureRate: 0 }).send("m1" as never, "hi").status).toBe("delivered");
  });
});
