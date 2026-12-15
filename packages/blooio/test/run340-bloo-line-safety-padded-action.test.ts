import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-line-safety-padded-action", () => {
  test("bloo-line-safety-padded-action", async () => {
    const seen: unknown[] = []; const sql = (strings: TemplateStringsArray, ...values: unknown[]) => { seen.push(values); return Promise.resolve([]); };
    const q = new OutboundQueue({ sql, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: {}, recipientWindowKey: () => "k" } as never);
    await q.setLineSafety(" Pause "); expect(JSON.stringify(seen)).toContain("pause"); expect(JSON.stringify(seen)).not.toContain(" Pause ");
  });
});
