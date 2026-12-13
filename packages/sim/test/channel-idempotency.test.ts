import { describe, expect, test } from "vitest";
import { SimChannel } from "../src/channel.ts";
describe("sim channel idempotency", () => {
  test("key reuse for another recipient delivers, returned messages are copies", () => {
    const channel = new SimChannel({ now: () => 1000 });
    const first = channel.send("m1" as never, "hello", { idempotencyKey: "k1" });
    const other = channel.send("m2" as never, "hello", { idempotencyKey: "k1" });
    expect(other.status).toBe("delivered");
    expect(other.to).toBe("m2");
    const replay = channel.send("m2" as never, "hello", { idempotencyKey: "k1" });
    expect(replay.status).toBe("duplicate");
    first.body = "mutated";
    expect(channel.all()[0]?.body).toBe("hello");
  });
});
