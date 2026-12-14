import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-queue-linesafety-blank-action", () => {
  test("bloo-queue-linesafety-blank-action", async () => {
    const seen: string[] = []; const sql = (strings: TemplateStringsArray) => { seen.push(strings.join("?")); return Promise.resolve([]); }; const q = new OutboundQueue({ sql, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "app", checks: {}, recipientWindowKey: () => "k" } as never); await q.setLineSafety("   "); expect(seen[0]).toContain("delete from platform.line_safety");
    await q.setLineSafety(" paused "); expect(seen[1]).toContain("insert into platform.line_safety");
  });
});
