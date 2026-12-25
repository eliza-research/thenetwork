import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { MINUTE } from "../../core/src/index.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { turnWatchMetrics } from "../service/turn-watch.ts";

describe.skipIf(!pgAvailable)("turn watch metrics hardening (Postgres)", () => {
  let url = "";
  let sql: SQL;
  const now = Date.UTC(2026, 10, 18, 18, 0, 0);

  beforeAll(async () => {
    url = await migratedDb("turn_watch_hardening");
    sql = new SQL(url);
  }, 120_000);

  beforeEach(async () => {
    await sql`delete from platform.inbound`;
    await sql`delete from platform.outbound`;
  });

  afterAll(async () => {
    if (sql) await sql.close();
    if (url) await dropDb(url);
  }, 60_000);

  test("receiptOf guards Object.prototype keys and maps unrecognized receipt outcomes fail-closed to ReceiptUnknown", async () => {
    const handledAt = new Date(now - 3 * MINUTE);
    await sql`insert into platform.inbound (id, received_at, arrived_at, handled_at, status, request_hash, sender_hash, compliance, response, replies, receipt_hash, receipt)
      values (
        'msg:proto-tostring',
        ${handledAt},
        ${handledAt},
        ${handledAt},
        'done',
        'req-proto-1',
        'snd-proto-1',
        true,
        ${{ outcome: "handled", replyKind: "compliance" }}::jsonb,
        ${[{ id: "rep-proto-1", kind: "compliance", body: "Stopped" }]}::jsonb,
        'rcpt-proto-1',
        ${{ outcome: "toString" }}::jsonb
      )`;

    const protoResult = await turnWatchMetrics(sql, now);
    expect(protoResult.conditions[0]).toEqual({
      condition: "RepliesUnconfirmed",
      overdue: 1,
      compliance: 1,
    });

    const ordinaryAt = new Date(now - 20 * MINUTE);
    await sql`insert into platform.inbound (id, received_at, arrived_at, handled_at, status, request_hash, sender_hash, compliance, response, replies, receipt_hash, receipt)
      values (
        'msg:unexpected-outcome',
        ${ordinaryAt},
        ${ordinaryAt},
        ${ordinaryAt},
        'done',
        'req-unexpected-1',
        'snd-unexpected-1',
        false,
        ${{ outcome: "handled" }}::jsonb,
        ${[{ id: "rep-unexpected-1", kind: "reply", body: "Hello" }]}::jsonb,
        'rcpt-unexpected-1',
        ${{ outcome: "pending" }}::jsonb
      )`;

    const unexpectedResult = await turnWatchMetrics(sql, now);
    expect(unexpectedResult.conditions[0]).toEqual({
      condition: "RepliesUnconfirmed",
      overdue: 2,
      compliance: 1,
    });
  });

  test("turnWatchMetrics guards non-array replies and non-object response or receipt JSONB without PostgreSQL 22023", async () => {
    const handledAt = new Date(now - 3 * MINUTE);
    await sql`insert into platform.inbound (id, received_at, arrived_at, handled_at, status, request_hash, sender_hash, compliance, response, replies, receipt_hash, receipt)
      values
      (
        'msg:non-array-replies',
        ${handledAt},
        ${handledAt},
        ${handledAt},
        'done',
        'req-bad-json-1',
        'snd-bad-json-1',
        false,
        ${{ outcome: "handled" }}::jsonb,
        ${{ corrupted: true }}::jsonb,
        null,
        null
      ),
      (
        'msg:non-object-response',
        ${handledAt},
        ${handledAt},
        ${handledAt},
        'done',
        'req-bad-json-2',
        'snd-bad-json-2',
        false,
        ${["handled"]}::jsonb,
        ${[{ id: "rep-bad-2", kind: "compliance", body: "Stop" }]}::jsonb,
        null,
        null
      ),
      (
        'msg:mixed-replies-and-array-receipt',
        ${handledAt},
        ${handledAt},
        ${handledAt},
        'done',
        'req-bad-json-3',
        'snd-bad-json-3',
        false,
        ${{ outcome: "handled" }}::jsonb,
        ${[123, "scalar", { id: "rep-valid-3", kind: "compliance", body: "Stop" }]}::jsonb,
        'rcpt-bad-json-3',
        ${["not-an-object"]}::jsonb
      )`;

    const result = await turnWatchMetrics(sql, now);
    expect(result.conditions).toEqual([
      { condition: "RepliesUnconfirmed", overdue: 1, compliance: 1 },
      { condition: "TurnUnresolved", overdue: 0, compliance: 0 },
      { condition: "DeliveryUnknown", overdue: 0, compliance: 0 },
    ]);
  });

  test("turnWatchMetrics classifies platform.inbound.compliance and response.replyKind compliance turns even when reply item omits kind", async () => {
    const handledAt = new Date(now - 3 * MINUTE);
    await sql`insert into platform.inbound (id, received_at, arrived_at, handled_at, status, request_hash, sender_hash, compliance, response, replies, receipt_hash, receipt)
      values
      (
        'msg:col-compliance-rejected',
        ${handledAt},
        ${handledAt},
        ${handledAt},
        'done',
        'req-col-comp-1',
        'snd-col-comp-1',
        true,
        ${{ outcome: "handled" }}::jsonb,
        ${[{ id: "rep-col-1", body: "Stopped" }]}::jsonb,
        'rcpt-col-comp-1',
        ${{ outcome: "rejected" }}::jsonb
      ),
      (
        'msg:resp-replykind-unconfirmed',
        ${handledAt},
        ${handledAt},
        ${handledAt},
        'done',
        'req-resp-comp-2',
        'snd-resp-comp-2',
        false,
        ${{ outcome: "handled", replyKind: "compliance" }}::jsonb,
        ${[{ id: "rep-col-2", body: "Stopped" }]}::jsonb,
        null,
        null
      )`;

    const result = await turnWatchMetrics(sql, now);
    expect(result.conditions[0]).toEqual({
      condition: "RepliesUnconfirmed",
      overdue: 2,
      compliance: 2,
    });
  });

  test("turnWatchMetrics rejects non-safe-integer, negative, and post-9999 timestamps before PostgreSQL 22007 or 22009", async () => {
    for (const invalidNow of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      now + 0.5,
      253_402_300_800_000,
    ]) {
      await expect(turnWatchMetrics(sql, invalidNow)).rejects.toThrow(RangeError);
    }
  });
});
