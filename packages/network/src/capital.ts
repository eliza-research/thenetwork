// Network capital (NC) wiring for the ConsentNetwork (docs/results/2026-10-08-network-capital.md,
// "Integration asks"). The Network emits ledger events through one typed emitter
// (NetworkOptions.onLedger) and reads the levers through an injected reader
// (NetworkOptions.capital). Both are optional: without them the Network behaves as before.
//
// packages/capital is imported by relative path, as packages/capital imports core and engine,
// so that no workspace dependency or lockfile change is added.
import type { MemberId } from "@thenetwork/core";
import { contributionEventReplayPriority } from "../../core/src/generated/contributionHistory.ts";
import { CapitalEventRejected, CapitalLedger, detectGaming, effortOverlay, organizingReach, resolveCapital, vouchCapacity, type CapitalConfigInput, type CapitalEvent, type CapitalEventInput, type GamingFlag, type NetworkEffort, type OrganizingReach } from "../../capital/src/index.ts";

export type { CapitalEvent, CapitalEventInput, GamingFlag, NetworkEffort, OrganizingReach };
export { CapitalLedger };

/** The base organizing reach and the floor effort (levers off): what the Network does without a reader. */
export const BASE_REACH = 8;
export const FLOOR_EFFORT: NetworkEffort = { conciergeResearchDepth: 3, intentReSearchDays: 3, planBuildingOptions: 3 };

/**
 * What the Network reads from the NC ledger at run time. Every function is about ONE member's own
 * entries (design 2.5): nothing here ranks one member against another.
 */
export interface CapitalReader {
  /** Invites this member may send per rolling 30 days (read at invite time). */
  vouchCapacity(member: MemberId, now: number): number;
  /** People a crew or plan this member hosts may reach; slots above the base go to members with the least recent participation. */
  organizingReach(member: MemberId, now: number): OrganizingReach;
  /** How much work the Network does for this member's own asks. */
  effort(member: MemberId, now: number): NetworkEffort;
  /** Gaming flags for the human review queue (rings, staged meetups, help farming). */
  flags?(now: number): GamingFlag[];
}

/** A reader over a CapitalLedger (the levers are pure functions of the member's own entries). */
export function ledgerReader(source: CapitalLedger | (() => CapitalLedger), cfg?: CapitalConfigInput): CapitalReader {
  const current = typeof source === "function" ? source : () => source;
  // The ledger's own config unless one is passed: thresholds must agree with what the ledger credits (capital-m1).
  const conf = cfg ? resolveCapital(cfg) : current().cfg;
  return {
    vouchCapacity: (m, now) => vouchCapacity(current().internalEntries(m), now, conf),
    organizingReach: (m, now) => organizingReach(current().internalEntries(m), now, conf),
    effort: (m, now) => effortOverlay(current().internalEntries(m), now, conf).network,
    flags: now => detectGaming(current().all(), now, conf),
  };
}

/**
 * Wire a ledger to a Network: `onLedger` records every event, `capital` reads the levers. Events
 * the ledger cannot take (out of time order after a restart) are counted, never thrown into the
 * Network's send path.
 */
export function capitalWiring(ledger = new CapitalLedger(), o: { reader?: boolean } = {}) {
  const counts: Record<string, number> = {};
  const rejects: { id: string; reason: string }[] = [];
  const onLedger = (e: CapitalEvent): boolean => {
    counts[e.type] = (counts[e.type] ?? 0) + 1;
    // A rejected event is kept with its id and reason (capital-3): the harness fails on any.
    try { ledger.record(e); return true; } catch (err) { rejects.push({ id: e.id, reason: err instanceof Error ? err.message.slice(0, 120) : "rejected" }); return false; }
  };
  const prepare = (events: readonly CapitalEvent[]) =>
    ledger.prepare(events, error => rejects.push({ id: error.eventId, reason: error.message.slice(0, 120) }));
  const replay = (rows: readonly { id: string; event: CapitalEvent | string }[], reset: boolean) => {
    const next = reset ? new CapitalLedger(ledger.cfg) : ledger;
    for (const { id, event } of rows) {
      try {
        const decoded: CapitalEvent = typeof event === "string" ? JSON.parse(event) : event;
        if (decoded?.id !== id) throw new CapitalEventRejected(id, "event ID differs from the stored ID");
        next.record(decoded);
      } catch (error) {
        if (!(error instanceof CapitalEventRejected || error instanceof SyntaxError)) throw error;
        rejects.push({ id, reason: error instanceof CapitalEventRejected ? error.reason : "invalid event JSON" });
      }
    }
    ledger = next;
  };
  return {
    get ledger() { return ledger; }, onLedger, prepare, replay, counts,
    rejected: () => rejects.length, rejects: () => [...rejects],
    ...(o.reader === false ? {} : { capital: ledgerReader(() => ledger) }),
  };
}

/** The committed log in replay order: event time, then the kind priority of spec/contributionHistory.md. */
export function sortCapitalEventsForReplay(events: readonly CapitalEvent[]): CapitalEvent[] {
  return [...events].sort((a, b) => a.t - b.t || contributionEventReplayPriority(a.type) - contributionEventReplayPriority(b.type));
}

/**
 * Replay the stored log of one app into a wiring. Runtimes of the same app save into one log, so
 * stored order can run against event time; replaying in stored order would drop the late event
 * from the ledger (out of time order) while the contribution history, which sorts, keeps it.
 */
export function replayCapitalEvents(wiring: ReturnType<typeof capitalWiring>, events: readonly CapitalEvent[]): void {
  for (const e of sortCapitalEventsForReplay(events)) {
    try { wiring.ledger.record(e); } catch { /* out of order: counted by the wiring only for new events */ }
  }
}
