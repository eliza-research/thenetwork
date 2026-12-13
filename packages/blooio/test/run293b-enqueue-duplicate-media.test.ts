import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { OutboundQueue, recipientWindowHasher } from "../src/outbound-queue.ts";

export function makeQueue() {
  return new OutboundQueue({
    sql: {} as never,
    clock: new SimClock(Date.UTC(2026, 9, 9, 16)),
    provider: { kind: "sim", async send(req: { idempotencyKey: string }) { return { providerMessageId: `sim:${req.idempotencyKey}`, status: "sent" as const }; } } as never,
    line: "+12125550100",
    app: "friends",
    checks: { live: () => true },
    recipientWindowKey: recipientWindowHasher("synthetic-unit-secret"),
  });
}

describe("enqueue duplicate media", () => {
  test("the stored row carries each attachment once", async () => {
    const q = makeQueue();
    let row: { media_urls?: string[] } | undefined;
    const tx = Object.assign(
      async (_strings: unknown, ...values: unknown[]) => {
        row = values.find((v) => v !== null && typeof v === "object" && "media_urls" in (v as object)) as { media_urls?: string[] };
        return [{ id: "m1" }];
      },
      { array: (xs: string[]) => xs },
    ) as never;
    await q.enqueue(tx, [{
      id: "m1",
      to: "+12125550101",
      kind: "transactional",
      text: "hi",
      mediaUrls: ["https://x.example/a.jpg", "https://x.example/a.jpg", "https://x.example/b.jpg"],
    }]);
    expect(row?.media_urls).toEqual(["https://x.example/a.jpg", "https://x.example/b.jpg"]);
  });
});
