import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { SimChannel } from "../src/channel.ts";

describe("SimChannel listener isolation", () => {
  test("a throwing member listener does not keep the Network from seeing STOP", () => {
    const channel = new SimChannel(new SimClock(0));
    const seen: string[] = [];
    channel.onDeliverToMember(() => { throw new Error("persona boom"); });
    channel.onInboundToNetwork(m => seen.push(m.body));
    const m = channel.receive("mem_1" as never, "STOP");
    expect(m.keyword).toBe("STOP");
    expect(channel.isOptedOut("mem_1" as never)).toBe(true);
    expect(seen).toEqual(["STOP"]);
  });

  test("a throwing first listener does not starve later listeners on send", () => {
    const channel = new SimChannel(new SimClock(0));
    const seen: string[] = [];
    channel.onDeliverToMember(() => { throw new Error("boom"); });
    channel.onDeliverToMember(m => seen.push(m.body));
    const m = channel.send("mem_1" as never, "hello");
    expect(m.status).toBe("delivered");
    expect(seen).toEqual(["hello"]);
  });
});
