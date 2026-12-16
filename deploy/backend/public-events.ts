import type { Clock } from "../../packages/core/src/clock.ts";
import type { DevLoopbackEnv } from "../../packages/core/src/dev-loopback.ts";
import type { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { publicEventRefreshDue } from "../../packages/core/src/generated/publicEventCatalog.ts";
import { importPublicEvents } from "../../packages/network/service/import-public-events.ts";

type PublicEventRefresh =
  | { kind: "lease_held" }
  | { kind: "not_due" }
  | { kind: "scanned"; published: boolean; events: number };

export function createPublicEventRefresh(o: { sql: SQL; clock: Clock; request?: typeof fetch; env?: DevLoopbackEnv }): () => Promise<PublicEventRefresh> {
  let attemptedAt: number | undefined;
  return async () => {
    const lease = await o.sql.reserve();
    try {
      const [held] = await lease<{ locked: boolean }[]>`select pg_try_advisory_lock(hashtext('thenetwork-public-events-refresh')) as locked`;
      if (!held?.locked) return { kind: "lease_held" };
      try {
        const [last] = await lease<{ checked_at: Date | null }[]>`select max(checked_at) as checked_at from network.public_event_imports`;
        const asOf = o.clock.now();
        // A checked_at in the future (clock skew between the writer and this
        // process) or an invalid date is not evidence of a recent scan:
        // trusting it suppresses the daily refresh until that future time
        // plus a day, and an invalid date makes the due check throw on every
        // tick. Treat both as no recorded scan so the catalog self-heals.
        // The same applies to an in-memory attempt stamped before a clock
        // correction moved now backwards.
        const recorded = last?.checked_at ? last.checked_at.getTime() : undefined;
        const checkedAt = recorded !== undefined && Number.isFinite(recorded) && recorded <= asOf ? recorded : undefined;
        const attempted = attemptedAt !== undefined && attemptedAt <= asOf ? attemptedAt : undefined;
        if (!publicEventRefreshDue(checkedAt !== undefined, checkedAt ?? 0, attempted !== undefined, attempted ?? 0, asOf)) return { kind: "not_due" };
        attemptedAt = asOf;
        const scan = await importPublicEvents(o.sql, o.clock, o.request, o.env);
        return { kind: "scanned", ...scan };
      } finally {
        await lease`select pg_advisory_unlock(hashtext('thenetwork-public-events-refresh'))`;
      }
    } finally {
      lease.release();
    }
  };
}
