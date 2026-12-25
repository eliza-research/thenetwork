import { expect, test } from "vitest";
import { SimChannel } from "../src/channel.ts";

test("an idempotency key reused for a different member still delivers to that member", () => {
  const channel = new SimChannel({ now: () => 0 } as never);
  const a = channel.send("member-a" as never, "hi A", { idempotencyKey: "k1" });
  const b = channel.send("member-b" as never, "hi B", { idempotencyKey: "k1" });
  const again = channel.send("member-a" as never, "hi A", { idempotencyKey: "k1" });
  expect(a.status).toBe("delivered");
  expect(b.status).toBe("delivered");
  expect(b.to).toBe("member-b");
  expect(again.status).toBe("duplicate");
  expect(channel.all()).toHaveLength(2);
});
