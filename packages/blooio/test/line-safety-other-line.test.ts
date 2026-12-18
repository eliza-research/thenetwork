import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import { OutboundQueue, recipientWindowHasher } from "../src/outbound-queue.ts";
import type { ChannelAdapter } from "../src/types.ts";

// A safety webhook names the line it is about (SafetyUpdate.line, parsed from
// phone_number / channel_address). An org-wide subscription delivers events for
// sibling lines too: an all-clear for another line must not clear this line's
// restriction, and another line's ban must not pause this line.
const LINE = "+12125550100";
const OTHER = "+12125559999";

function makeQueue(line = LINE) {
  const queries: { text: string; values: unknown[] }[] = [];
  const sql = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    queries.push({ text: strings.join("?").replace(/\s+/g, " ").trim(), values });
    return Promise.resolve([]);
  }) as unknown as SQL;
  const provider: ChannelAdapter = {
    kind: "sim",
    async send(req) { return { providerMessageId: `sim:${req.idempotencyKey}`, status: "sent" }; },
  };
  const queue = new OutboundQueue({
    sql, clock: new SimClock(Date.UTC(2026, 11, 17, 12)), provider, line, app: "friends",
    checks: { live: () => true }, recipientWindowKey: recipientWindowHasher("synthetic-unit-secret"),
  });
  return { queue, queries };
}

describe("setLineSafety ignores a safety event naming another line", () => {
  test("another line's all-clear does not clear this line, and its ban does not pause this line", async () => {
    const { queue, queries } = makeQueue();
    await queue.setLineSafety("none", "safety.state_changed", OTHER);
    await queue.setLineSafety("review", "safety.number_banned", OTHER);
    await queue.setLineSafety(undefined, "safety.state_changed", "1 (212) 555-9999");
    await queue.setLineSafety("review", "safety.number_banned", "0012125559999");
    expect(queries).toEqual([]);
  });

  test("this line's own event still applies, in any spelling", async () => {
    const { queue, queries } = makeQueue();
    await queue.setLineSafety("reply_only", "safety.state_changed", "2125550100");
    await queue.setLineSafety("none", "safety.state_changed", LINE);
    expect(queries.map(q => q.text)).toEqual([
      expect.stringContaining("insert into platform.line_safety"),
      expect.stringContaining("delete from platform.line_safety"),
    ]);
    expect(queries[0]!.values[0]).toBe(LINE);
    expect(queries[1]!.values[0]).toBe(LINE);
  });

  test("an event naming no line, or a non-phone channel address, keeps the current behaviour", async () => {
    const { queue, queries } = makeQueue();
    await queue.setLineSafety("review", "safety.number_banned");
    await queue.setLineSafety("none", "safety.state_changed", "agent@example.com");
    expect(queries).toHaveLength(2);
  });
});

test("a non-E.164 stored line still recognises its own safety event", async () => {
  const { queue, queries } = makeQueue("2125550100");
  await queue.setLineSafety("review", "safety.number_banned", LINE);
  await queue.setLineSafety("none", "safety.state_changed", OTHER);
  expect(queries).toHaveLength(1);
  expect(queries[0]!.text).toContain("insert into platform.line_safety");
});
