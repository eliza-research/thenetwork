import { describe, expect, test } from "vitest";
import { SimChannel } from "../src/channel.ts";

describe("sim-channel-stop-listener-throw", () => {
  test("sim-channel-stop-listener-throw", () => {
    const channel = new SimChannel({ now: () => 1000 } as never);
    channel.onDeliverToMember(() => { throw new Error("listener down"); });
    const seen: string[] = [];
    channel.onInboundToNetwork((m) => seen.push(m.body));
    expect(() => channel.receive("m1" as never, "STOP")).not.toThrow();
    expect(seen).toEqual(["STOP"]);
    expect(channel.isOptedOut("m1" as never)).toBe(true);
  });
});
