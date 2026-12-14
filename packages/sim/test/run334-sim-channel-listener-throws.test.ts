import { describe, expect, test } from "vitest";
import { SimChannel } from "../src/channel.ts";

describe("sim-channel-listener-throws", () => {
  test("sim-channel-listener-throws", () => {
    const channel = new SimChannel({ now: () => 0 }); const seen: string[] = []; channel.onDeliverToMember(() => { throw new Error("listener down"); }); channel.onDeliverToMember((m) => seen.push(m.body)); const sent = channel.send("m1" as never, "hello"); expect(sent.status).toBe("delivered"); expect(seen).toEqual(["hello"]);
    { const channel = new SimChannel({ now: () => 0 }); const seen: string[] = []; channel.onDeliverToMember((m) => seen.push(m.body)); channel.send("m1" as never, "hi"); expect(seen).toEqual(["hi"]); const inbound: string[] = []; channel.onInboundToNetwork(() => { throw new Error("listener down"); }); channel.onInboundToNetwork((m) => inbound.push(m.body)); channel.receive("m1" as never, "yo"); expect(inbound).toEqual(["yo"]); const replies: string[] = []; channel.onDeliverToMember(() => { throw new Error("listener down"); }); channel.onDeliverToMember((m) => replies.push(m.body)); channel.receive("m1" as never, "HELP"); expect(replies).toHaveLength(1); expect(replies[0]).toBeTruthy(); }
  });
});
