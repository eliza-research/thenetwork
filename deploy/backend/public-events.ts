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
      let outcome: PublicEventRefresh | undefined;
      let failure: unknown;
      let failed = false;
      try {
        const [last] = await lease<{ checked_at: Date | null }[]>`select max(checked_at) as checked_at from network.public_event_imports`;
        const asOf = o.clock.now();
        const checkedAt = last?.checked_at ? last.checked_at.getTime() : undefined;
        if (!publicEventRefreshDue(checkedAt !== undefined, checkedAt ?? 0, attemptedAt !== undefined, attemptedAt ?? 0, asOf)) {
          outcome = { kind: "not_due" };
        } else {
          attemptedAt = asOf;
          const scan = await importPublicEvents(o.sql, o.clock, o.request, o.env);
          outcome = { kind: "scanned", ...scan };
        }
      } catch (error) {
        failed = true;
        failure = error;
      }
      try {
        await lease`select pg_advisory_unlock(hashtext('thenetwork-public-events-refresh'))`;
      } catch (unlockError) {
        // A failed unlock must not replace the scan failure that explains
        // why this refresh did not happen; it only surfaces on its own
        // when the refresh itself completed.
        if (!failed) throw unlockError;
      }
      if (failed) throw failure;
      return outcome!;
    } finally {
      lease.release();
    }
  };
}
