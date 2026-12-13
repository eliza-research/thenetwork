import { describe, expect, it } from "vitest";
import { SimChannel } from "../src/channel.ts";
describe("SimChannel idempotency", () => {
  it("same key and content duplicates, other content throws", () => {
    const ch = new SimChannel({ now: () => 1000 });
    ch.send("m1" as never, "hi", { idempotencyKey: "k1" });
    expect(ch.send("m1" as never, "hi", { idempotencyKey: "k1" }).status).toBe("duplicate");
    expect(() => ch.send("m1" as never, "other", { idempotencyKey: "k1" })).toThrow(/other content/);
    expect(() => ch.send("m2" as never, "hi", { idempotencyKey: "k1" })).toThrow(/other content/);
  });
});
