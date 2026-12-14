import { describe, expect, it } from "vitest";
import { SimChannel } from "../src/channel.ts";

const clock = { now: () => 0 } as never;
describe("SimChannel failureRate", () => {
  it("delivers at rate 0 and fails at rate 1", () => {
    expect(new SimChannel(clock, { failureRate: 0 }).send("m1" as never, "hi").status).toBe("delivered");
    expect(new SimChannel(clock, { failureRate: 1 }).send("m1" as never, "hi").status).toBe("failed");
  });
  it("refuses a rate outside 0..1", () => {
    for (const failureRate of [NaN, Infinity, -0.1, 1.5]) {
      expect(() => new SimChannel(clock, { failureRate })).toThrow(RangeError);
    }
  });
});
