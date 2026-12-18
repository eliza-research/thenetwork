import { describe, expect, test } from "vitest";
import { SimChannel } from "../src/channel.ts";
import type { MemberId } from "@thenetwork/core";

const clock = { now: () => 1_700_000_000_000 };
const member = "m1" as MemberId;

describe("SimChannel idempotency", () => {
  test("a send suppressed by STOP can be retried with the same key after START", () => {
    const ch = new SimChannel(clock);
    ch.receive(member, "STOP");
    const suppressed = ch.send(member, "hello", { idempotencyKey: "k1" });
    expect(suppressed.status).toBe("suppressed_opted_out");
    ch.receive(member, "START");
    const retried = ch.send(member, "hello", { idempotencyKey: "k1" });
    expect(retried.status).toBe("delivered");
    const again = ch.send(member, "hello", { idempotencyKey: "k1" });
    expect(again.status).toBe("duplicate");
  });

  test("a delivered send still deduplicates on its key", () => {
    const ch = new SimChannel(clock);
    expect(ch.send(member, "hi", { idempotencyKey: "k2" }).status).toBe("delivered");
    expect(ch.send(member, "hi", { idempotencyKey: "k2" }).status).toBe("duplicate");
  });
});
