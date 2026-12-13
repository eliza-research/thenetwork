import { describe, expect, it } from "vitest";
import { SimChannel } from "../src/channel.ts";

describe("SimChannel listener isolation", () => {
  it("a throwing listener stops neither delivery nor later listeners", () => {
    const channel = new SimChannel({ now: () => 1000 });
    const seen: string[] = [];
    channel.onDeliverToMember(() => { throw new Error("boom"); });
    channel.onDeliverToMember((m) => seen.push(m.body));
    const sent = channel.send("m1" as never, "hello");
    expect(sent.status).toBe("delivered");
    expect(seen).toEqual(["hello"]);
    channel.onInboundToNetwork(() => { throw new Error("boom"); });
    expect(() => channel.receive("m1" as never, "STOP")).not.toThrow();
    expect(channel.isOptedOut("m1" as never)).toBe(true);
  });
});
