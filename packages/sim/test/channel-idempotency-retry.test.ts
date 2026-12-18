import { describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { SimChannel } from "../src/channel.ts";

describe("SimChannel idempotency retry", () => {
  it("a STOP-suppressed send can be retried under the same key after START", () => {
    const channel = new SimChannel(new SimClock(0));
    channel.receive("member-1", "STOP");
    const suppressed = channel.send("member-1", "Hello", { idempotencyKey: "k1" });
    expect(suppressed.status).toBe("suppressed_opted_out");
    channel.receive("member-1", "START");
    const retried = channel.send("member-1", "Hello", { idempotencyKey: "k1" });
    expect(retried.status).toBe("delivered");
    const repeat = channel.send("member-1", "Hello", { idempotencyKey: "k1" });
    expect(repeat).toMatchObject({ id: retried.id, status: "duplicate" });
  });

  it("a failed send can be retried under the same key", () => {
    const channel = new SimChannel(new SimClock(0), { failureRate: 1 });
    const first = channel.send("member-1", "Hello", { idempotencyKey: "k2" });
    expect(first.status).toBe("failed");
    const retried = channel.send("member-1", "Hello", { idempotencyKey: "k2" });
    expect(retried.status).not.toBe("duplicate");
    expect(retried.id).not.toBe(first.id);
  });
});
