import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("blooio-line-safety-none-case", () => {
  test("blooio-line-safety-none-case", async () => {
    const seen: string[] = []; const sql = (strings: TemplateStringsArray) => { seen.push(strings.join("?")); return Promise.resolve([]); }; const q = new OutboundQueue({ sql, clock: { now: () => 0 }, provider: {}, line: "+15551234567", app: "app", checks: {}, recipientWindowKey: () => "k" } as never); await q.setLineSafety(" None "); expect(seen[0]).toContain("delete from platform.line_safety");
    await q.setLineSafety("pause"); expect(seen[1]).toContain("insert into platform.line_safety");
  });
});
