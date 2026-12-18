import { describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { SimChannel } from "../src/channel.ts";

describe("SimChannel idempotency keys", () => {
  it("does not drop a different message that reuses a key", () => {
    const channel = new SimChannel(new SimClock(0));
    const first = channel.send("member-1", "Hello", { idempotencyKey: "same-key" });
    const otherRecipient = channel.send("member-2", "Hello", { idempotencyKey: "same-key" });
    const otherBody = channel.send("member-1", "A different update", { idempotencyKey: "same-key" });
    expect(first.status).toBe("delivered");
    expect(otherRecipient).toMatchObject({ to: "member-2", body: "Hello", status: "delivered" });
    expect(otherBody).toMatchObject({ to: "member-1", body: "A different update", status: "delivered" });
    expect(channel.all()).toHaveLength(3);
    expect(channel.messagesFor("member-2")).toHaveLength(1);
  });

  it("still deduplicates the same recipient and body under the same key", () => {
    const channel = new SimChannel(new SimClock(0));
    const first = channel.send("member-1", "Hello", { idempotencyKey: "same-key" });
    const repeat = channel.send("member-1", "Hello", { idempotencyKey: "same-key" });
    const unkeyed = channel.send("member-1", "Hello");
    expect(repeat).toMatchObject({ id: first.id, to: "member-1", body: "Hello", status: "duplicate" });
    expect(unkeyed.status).toBe("delivered");
    expect(channel.all()).toHaveLength(2);
  });
});
