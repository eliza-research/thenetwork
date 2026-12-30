import type { AppId, MemberId } from "@thenetwork/core";
import { standingCeiling, type LaneSide, type MatchLane } from "../../../core/src/generated/matchLane.ts";
import { observeStanding, standingHistoryUsable } from "../../../core/src/generated/memberStanding.ts";
import { sha256 } from "../hash.ts";
import type { MemberStandingRow } from "../types.ts";
import type { World } from "../world.ts";

type StandingMembership = Pick<MemberStandingRow, "memberId" | "lane" | "side">;

/** One position per member, lane and side, including a synthetic job seat's own member id. */
export function standingKey({ memberId, lane, side }: StandingMembership): string {
  return JSON.stringify([memberId, lane, side]);
}

/** A scoped, opaque source identity suitable for storage and for removal of a profile fact. */
export function standingEvidenceKey(app: AppId, memberId: MemberId, lane: MatchLane, side: LaneSide, sourceId: string): string {
  return sha256(JSON.stringify(["member-standing-evidence", app, memberId, lane, side, sourceId]));
}

function isValidEvidenceList(ids: unknown): ids is readonly string[] {
  if (!Array.isArray(ids)) return false;
  for (let i = 0; i < ids.length; i++) {
    if (!Object.hasOwn(ids, i)) return false;
    const item = ids[i];
    if (typeof item !== "string" || item.length === 0) return false;
  }
  return true;
}

function previousObservations(rows: readonly MemberStandingRow[]): Map<string, MemberStandingRow> {
  const prior = new Map<string, MemberStandingRow>();
  if (!Array.isArray(rows)) return prior;
  const duplicates = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    if (!Object.hasOwn(rows, i)) continue;
    const row = rows[i];
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    if (typeof row.memberId !== "string" || row.memberId.length === 0
      || typeof row.lane !== "string" || row.lane.length === 0
      || typeof row.side !== "string" || row.side.length === 0) continue;
    if (!Number.isSafeInteger(row.value) || row.value < 0 || row.value > standingCeiling
      || !Number.isSafeInteger(row.observedAt) || row.observedAt < 0 || !isValidEvidenceList(row.evidenceIds)) continue;
    const key = standingKey(row);
    if (prior.has(key)) duplicates.add(key);
    prior.set(key, row);
  }
  for (const key of duplicates) prior.delete(key);
  return prior;
}

/** Observe each eligible membership once after profiles have been put in canonical order. */
export function standingObservations(w: World, updates?: MemberStandingRow[]) {
  if (w.input.memberStanding === undefined) return (_: StandingMembership, target: number) => target;
  const prior = previousObservations(w.input.memberStanding);
  const observedHere = new Map<string, number>();
  const now = Number.isSafeInteger(w.now) ? w.now : -1;

  return (member: StandingMembership, target: number, sourceIds: readonly string[] = []): number => {
    const key = standingKey(member);
    const done = observedHere.get(key);
    if (done !== undefined) return done;
    const { memberId, lane, side } = member;
    const sources = new Set<string>();
    if (Array.isArray(sourceIds)) {
      for (let i = 0; i < sourceIds.length; i++) {
        if (!Object.hasOwn(sourceIds, i)) continue;
        const id = sourceIds[i];
        if (typeof id === "string" && id.length > 0) {
          sources.add(standingEvidenceKey(w.pack.id, memberId, lane, side, id));
        }
      }
    }
    const previous = prior.get(key);
    // spec/memberStanding.md, "Standing history requires current account and lane authority"
    const hasBackedEvidence = previous !== undefined
      && previous.evidenceIds.length > 0
      && previous.evidenceIds.every(id => sources.has(id));
    const authorized = standingHistoryUsable(previous !== undefined, hasBackedEvidence) ? previous : undefined;
    const { standing: value, updatedAt: observedAt } = observeStanding(authorized?.value ?? target, authorized?.observedAt ?? now, target, now, authorized !== undefined);
    observedHere.set(key, value);
    if (observedAt >= 0 && (!authorized || value !== authorized.value || observedAt !== authorized.observedAt)) {
      updates?.push({ memberId, lane, side, value, observedAt, evidenceIds: [...sources].sort() });
    }
    return value;
  };
}
