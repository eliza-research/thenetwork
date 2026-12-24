import type { Clock } from "../../packages/core/src/clock.ts";
import type { DevLoopbackEnv } from "../../packages/core/src/dev-loopback.ts";
import type { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { publicEventRefreshDue } from "../../packages/core/src/generated/publicEventCatalog.ts";
import { importPublicEvents } from "../../packages/network/service/import-public-events.ts";

type PublicEventRefresh =
  | { kind: "lease_held" }
  | { kind: "not_due" }
  | { kind: "scanned"; published: boolean; events: number };

function parseTimestampMs(value: unknown): number | undefined {
  let ms: number;
  if (value instanceof Date) ms = value.getTime();
  else if (typeof value === "number") ms = value;
  else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    ms = Date.parse(trimmed);
  } else return undefined;
  if (!Number.isFinite(ms)) return undefined;
  const truncated = Math.trunc(ms);
  return Number.isSafeInteger(truncated) ? truncated : undefined;
}

export function createPublicEventRefresh(o: { sql: SQL; clock: Clock; request?: typeof fetch; env?: DevLoopbackEnv }): () => Promise<PublicEventRefresh> {
  let attemptedAt: number | undefined;
  return async () => {
    const lease = await o.sql.reserve();
    try {
      const [held] = await lease<{ locked: boolean }[]>`select pg_try_advisory_lock(hashtext('thenetwork-public-events-refresh')) as locked`;
      if (!held?.locked) return { kind: "lease_held" };
      let primaryFailed = false;
      try {
        const [last] = await lease<{ checked_at: Date | string | null }[]>`select max(checked_at) as checked_at from network.public_event_imports`;
        const rawAsOf = o.clock.now();
        if (typeof rawAsOf !== "number" || !Number.isFinite(rawAsOf)) {
          throw new Error(`Invalid clock timestamp for public event refresh: ${String(rawAsOf)}`);
        }
        const asOf = Math.trunc(rawAsOf);
        if (!Number.isSafeInteger(asOf)) {
          throw new Error(`Unsafe clock timestamp for public event refresh: ${String(rawAsOf)}`);
        }
        const checkedAt = parseTimestampMs(last?.checked_at);
        if (
          checkedAt !== undefined
          && (!Number.isSafeInteger(asOf - checkedAt))
        ) {
          throw new Error(`Public event refresh timestamp delta out of safe range: ${asOf} - ${checkedAt}`);
        }
        if (
          attemptedAt !== undefined
          && (!Number.isSafeInteger(asOf - attemptedAt))
        ) {
          throw new Error(`Public event retry timestamp delta out of safe range: ${asOf} - ${attemptedAt}`);
        }
        if (!publicEventRefreshDue(checkedAt !== undefined, checkedAt ?? 0, attemptedAt !== undefined, attemptedAt ?? 0, asOf)) return { kind: "not_due" };
        attemptedAt = asOf;
        const scan = await importPublicEvents(o.sql, { now: () => asOf }, o.request, o.env);
        return { kind: "scanned", ...scan };
      } catch (err) {
        primaryFailed = true;
        throw err;
      } finally {
        try {
          await lease`select pg_advisory_unlock(hashtext('thenetwork-public-events-refresh'))`;
        } catch (unlockErr) {
          if (!primaryFailed) throw unlockErr;
        }
      }
    } finally {
      lease.release();
    }
  };
}
