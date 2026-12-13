import { describe, expect, it } from "vitest";
import { SimChannel } from "../src/channel.ts";
describe("SimChannel failureRate", () => {
  it("a rate above 1 fails every send, NaN fails none", () => {
    const clock = { now: () => 1000 };
    expect(new SimChannel(clock, { failureRate: 2 }).send("m1" as never, "hi").status).toBe("failed");
    expect(new SimChannel(clock, { failureRate: Number.NaN }).send("m1" as never, "hi").status).toBe("delivered");
    expect(new SimChannel(clock, { failureRate: -1 }).send("m1" as never, "hi").status).toBe("delivered");
  });
});
