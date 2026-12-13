import type { SQL } from "../../core/src/runtime/postgres.ts";
import {
  turnWatchComplianceAfterMs, turnWatchOverdue, turnWatchPossibleCompliance, turnWatchReplyAfterMs, turnWatchUnconfirmed, turnWatchWindowMs,
  type TurnWatchCondition, type TurnWatchReceipt,
} from "../../core/src/generated/opsAlertDispatch.ts";
import { signedTurnAwaitingResolution } from "./inbox.ts";

interface TurnWatchCount {
  condition: TurnWatchCondition;
  overdue: number;
  compliance: number;
}
export interface TurnWatchMetrics { conditions: TurnWatchCount[] }

interface Group { compliance: boolean; receipt: string | null; band: number; n: number }

const MAX_TIMESTAMP_MS = 253_402_300_799_999;

const RECEIPTS: Record<string, TurnWatchReceipt> = {
  unknown: "ReceiptUnknown",
  rejected: "ReceiptRejected",
  accepted: "ReceiptAccepted",
};

function receiptOf(outcome: string | null): TurnWatchReceipt {
  if (outcome === null) return "NoReceipt";
  return Object.hasOwn(RECEIPTS, outcome) ? RECEIPTS[outcome]! : "ReceiptUnknown";
}

export async function turnWatchMetrics(sql: SQL, now: number): Promise<TurnWatchMetrics> {
  if (typeof now !== "number" || !Number.isSafeInteger(now) || now < 0 || now > MAX_TIMESTAMP_MS) {
    throw new RangeError(`turn watch: invalid timestamp ${String(now)}`);
  }
  const [e0, e1, e2] = [turnWatchComplianceAfterMs, turnWatchReplyAfterMs, turnWatchWindowMs].sort((a, b) => a - b) as [number, number, number];
  const cut = (ms: number) => new Date(now - ms);
  const band = (column: string) =>
    sql`case when ${sql(column)} > ${cut(e1)} then ${e0}::bigint when ${sql(column)} > ${cut(e2)} then ${e1}::bigint else ${e2}::bigint end`;
  const youngest = cut(e0);
  const unconfirmed = await sql<Group[]>`select compliance, receipt, ${band("handled_at")} as band, count(*)::int as n from (
      select (coalesce(compliance, false)
          or (case when jsonb_typeof(response) = 'object' then response->>'replyKind' = 'compliance' else false end)
          or exists(
            select 1 from jsonb_array_elements(case when jsonb_typeof(replies) = 'array' then replies else '[]'::jsonb end) r
            where jsonb_typeof(r) = 'object' and r->>'kind' = 'compliance'
          )) as compliance,
        case when receipt_hash is null or jsonb_typeof(receipt) <> 'object' then null else receipt->>'outcome' end as receipt,
        handled_at
      from platform.inbound
      where request_hash is not null and status = 'done'
        and case when jsonb_typeof(response) = 'object' then response->>'outcome' = 'handled' else false end
        and case when jsonb_typeof(replies) = 'array' then jsonb_array_length(replies) else 0 end > 0
        and handled_at <= ${youngest}) t
    group by 1, 2, 3`;
  const unresolved = await sql<Group[]>`select false as compliance, null as receipt, ${band("arrived_at")} as band, count(*)::int as n
    from platform.inbound where ${signedTurnAwaitingResolution(sql)} and arrived_at <= ${youngest} group by 1, 2, 3`;
  const unknown = await sql<Group[]>`select kind = 'compliance' as compliance, null as receipt, ${band("next_attempt_at")} as band, count(*)::int as n
    from platform.outbound where status = 'unknown_acceptance' and next_attempt_at <= ${youngest} group by 1, 2, 3`;
  const count = (condition: TurnWatchCondition, groups: Group[]): TurnWatchCount => {
    let overdue = 0, compliance = 0;
    for (const g of groups) {
      const n = Number(g.n);
      if (!Number.isSafeInteger(n) || n <= 0) continue;
      const c = g.compliance === true;
      if (condition === "RepliesUnconfirmed" && !turnWatchUnconfirmed(receiptOf(g.receipt), c)) continue;
      if (!turnWatchOverdue(condition, c, Number(g.band))) continue;
      overdue += n;
      if (turnWatchPossibleCompliance(condition, c)) compliance += n;
    }
    return { condition, overdue, compliance };
  };
  return { conditions: [count("RepliesUnconfirmed", unconfirmed), count("TurnUnresolved", unresolved), count("DeliveryUnknown", unknown)] };
}
