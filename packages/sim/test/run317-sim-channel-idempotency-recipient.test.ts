import { describe, expect, test } from "vitest";
import { SimChannel } from "../src/channel.ts";

describe("sim-channel-idempotency-recipient", () => {
  test("sim-channel-idempotency-recipient", () => {
    const channel = new SimChannel({ now: () => 0 });
    expect(channel.send("m1" as never, "hi", { idempotencyKey: "k" }).status).toBe("delivered");
    expect(channel.send("m2" as never, "hi", { idempotencyKey: "k" }).status).toBe("delivered");
    expect(channel.send("m1" as never, "hi", { idempotencyKey: "k" }).status).toBe("duplicate");
  });
});
