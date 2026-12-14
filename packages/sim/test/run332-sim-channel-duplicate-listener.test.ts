import { describe, expect, test } from "vitest";
import { SimChannel } from "../src/channel.ts";
import { SimClock } from "@thenetwork/core";

describe("sim-channel-duplicate-listener", () => {
  test("sim-channel-duplicate-listener", () => {
    const channel = new SimChannel(new SimClock(1000)); let delivered = 0; const onMember = () => { delivered += 1; }; channel.onDeliverToMember(onMember); channel.onDeliverToMember(onMember); channel.send("m1" as never, "hello"); expect(delivered).toBe(1); let inbound = 0; const onNetwork = () => { inbound += 1; }; channel.onInboundToNetwork(onNetwork); channel.onInboundToNetwork(onNetwork); channel.receive("m1" as never, "hi"); expect(inbound).toBe(1);
    const channel2 = new SimChannel(new SimClock(1000)); let count = 0; channel2.onDeliverToMember(() => { count += 1; }); channel2.onDeliverToMember(() => { count += 10; }); channel2.send("m1" as never, "hello"); expect(count).toBe(11);
  });
});
