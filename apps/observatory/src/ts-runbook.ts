import { createHash } from "node:crypto";
import type { Clock } from "@thenetwork/core";
import type { AppId } from "./apps.ts";
import type { Mode } from "./types.ts";

export type NcmecIncidentSeverity =
  | "csam_suspected"
  | "grooming_solicitation"
  | "minor_exploitation";

export interface AgeConflictQuarantineRecord {
  readonly incidentId: string;
  readonly app: AppId;
  readonly mode: Mode;
  readonly memberId: string;
  readonly personId?: string;
  readonly ageConflict: true;
  readonly teenReady: false;
  readonly status: "HeldForStaff";
  readonly teenStopTriggered: boolean;
  readonly conflictSignals: readonly string[];
  readonly officerName: string;
  readonly actor: string;
  readonly reason: string;
  readonly createdAtMs: number;
}

export interface NcmecEscalationRecord {
  readonly incidentId: string;
  readonly ncmecReportRef: string;
  readonly statute: "18 U.S.C. § 2258A";
  readonly preservationHoldDays: 90;
  readonly app: AppId;
  readonly mode: Mode;
  readonly memberId: string;
  readonly personId?: string;
  readonly severity: NcmecIncidentSeverity;
  readonly accountSuspended: true;
  readonly teenReadyForcedFalse: true;
  readonly teenStopTriggered: boolean;
  readonly evidenceDigestSha256: string;
  readonly officerName: string;
  readonly actor: string;
  readonly reason: string;
  readonly escalatedAtMs: number;
  readonly status: "escalated_to_ncmec";
}

export interface AgeConflictQuarantineInput {
  readonly app: AppId;
  readonly mode?: Mode;
  readonly memberId: string;
  readonly personId?: string;
  readonly conflictSignals: readonly string[];
  readonly triggerTeenStop?: boolean;
  readonly officerName: string;
  readonly actor: string;
  readonly reason: string;
}

export interface NcmecEscalationInput {
  readonly app: AppId;
  readonly mode?: Mode;
  readonly memberId: string;
  readonly personId?: string;
  readonly severity: NcmecIncidentSeverity;
  readonly evidenceSummary: string;
  readonly triggerTeenStop?: boolean;
  readonly officerName: string;
  readonly actor: string;
  readonly reason: string;
}

export interface TsIncidentSnapshotFilter {
  readonly app?: AppId;
  readonly mode?: Mode;
}

const VALID_SEVERITIES = new Set<NcmecIncidentSeverity>([
  "csam_suspected",
  "grooming_solicitation",
  "minor_exploitation",
]);

export function isValidNcmecSeverity(raw: unknown): raw is NcmecIncidentSeverity {
  return typeof raw === "string" && VALID_SEVERITIES.has(raw as NcmecIncidentSeverity);
}

/**
 * Trust & Safety Incident Runbook for Issue #1684:
 * - `ageConflict` quarantine (`teenReady = false`, `HeldForStaff`, optional `teenStop`)
 * - Mandatory `18 U.S.C. § 2258A` NCMEC CyberTipline escalation with 90-day preservation hold
 *   (`18 U.S.C. § 2258A(h)`) and accountable named Trust & Safety Officer attribution.
 *
 * Strictly uses injected `Clock` (never `Date.now()`) and hashes evidence payloads with SHA-256
 * so raw sensitive evidence is never stored in audit records.
 */
export class TsIncidentRunbook {
  private readonly clock: Clock;
  private readonly ageConflicts: AgeConflictQuarantineRecord[] = [];
  private readonly ncmecReports: NcmecEscalationRecord[] = [];
  private readonly teenStopScopes = new Set<string>();
  private seq = 0;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  private scopeKey(mode: Mode, app: AppId): string {
    return `${mode}:${app}`;
  }

  isTeenStopActive(filter?: TsIncidentSnapshotFilter): boolean {
    if (!filter?.app && !filter?.mode) return this.teenStopScopes.size > 0;
    for (const key of this.teenStopScopes) {
      const [m, a] = key.split(":") as [Mode, AppId];
      if (filter.mode && m !== filter.mode) continue;
      if (filter.app && a !== filter.app) continue;
      return true;
    }
    return false;
  }

  quarantineAgeConflict(input: AgeConflictQuarantineInput): AgeConflictQuarantineRecord {
    const officerName = input.officerName.trim();
    const reason = input.reason.trim();
    if (officerName.length < 2) throw new Error("Named Trust & Safety Officer is required.");
    if (reason.length < 5) throw new Error("A reason of at least 5 characters is required.");
    if (!input.memberId.trim()) throw new Error("memberId is required.");

    const nowMs = this.clock.now();
    const id = ++this.seq;
    const mode: Mode = input.mode ?? "game";
    const triggerTeenStop = input.triggerTeenStop === true;
    if (triggerTeenStop) this.teenStopScopes.add(this.scopeKey(mode, input.app));

    const record: AgeConflictQuarantineRecord = {
      incidentId: `ageconf_${nowMs}_${id}`,
      app: input.app,
      mode,
      memberId: input.memberId.trim(),
      ...(input.personId?.trim() ? { personId: input.personId.trim() } : {}),
      ageConflict: true,
      teenReady: false,
      status: "HeldForStaff",
      teenStopTriggered: triggerTeenStop,
      conflictSignals: input.conflictSignals.map((s) => s.trim()).filter(Boolean),
      officerName,
      actor: input.actor,
      reason,
      createdAtMs: nowMs,
    };
    this.ageConflicts.push(record);
    return record;
  }

  prepareNcmecEscalation(input: NcmecEscalationInput): NcmecEscalationRecord {
    const officerName = input.officerName.trim();
    const reason = input.reason.trim();
    if (officerName.length < 2) throw new Error("Named Trust & Safety Officer is required.");
    if (reason.length < 5) throw new Error("A reason of at least 5 characters is required.");
    if (!input.memberId.trim()) throw new Error("memberId is required.");
    if (!isValidNcmecSeverity(input.severity)) {
      throw new Error("Invalid NCMEC severity classification.");
    }

    const nowMs = this.clock.now();
    const id = ++this.seq;
    const mode: Mode = input.mode ?? "game";
    const triggerTeenStop = input.triggerTeenStop === true;

    const evidenceDigestSha256 = createHash("sha256")
      .update(
        JSON.stringify([
          "ncmec-2258a-v1",
          input.app,
          input.memberId.trim(),
          input.severity,
          input.evidenceSummary.trim(),
          nowMs,
        ]),
      )
      .digest("hex");

    return {
      incidentId: `ncmec_${nowMs}_${id}`,
      ncmecReportRef: `CT-${new Date(nowMs).toISOString().slice(0, 10).replace(/-/g, "")}-${evidenceDigestSha256.slice(0, 10).toUpperCase()}`,
      statute: "18 U.S.C. § 2258A",
      preservationHoldDays: 90,
      app: input.app,
      mode,
      memberId: input.memberId.trim(),
      ...(input.personId?.trim() ? { personId: input.personId.trim() } : {}),
      severity: input.severity,
      accountSuspended: true,
      teenReadyForcedFalse: true,
      teenStopTriggered: triggerTeenStop,
      evidenceDigestSha256,
      officerName,
      actor: input.actor,
      reason,
      escalatedAtMs: nowMs,
      status: "escalated_to_ncmec",
    };
  }

  commitNcmecEscalation(record: NcmecEscalationRecord): NcmecEscalationRecord {
    if (record.teenStopTriggered) this.teenStopScopes.add(this.scopeKey(record.mode, record.app));
    this.ncmecReports.push(record);
    return record;
  }

  escalateNcmecCyberTipline(input: NcmecEscalationInput): NcmecEscalationRecord {
    return this.commitNcmecEscalation(this.prepareNcmecEscalation(input));
  }

  snapshot(filter?: TsIncidentSnapshotFilter): {
    teenStopActive: boolean;
    ageConflicts: readonly AgeConflictQuarantineRecord[];
    ncmecEscalations: readonly NcmecEscalationRecord[];
  } {
    const matches = (r: { readonly app: AppId; readonly mode: Mode }) =>
      (!filter?.app || r.app === filter.app) && (!filter?.mode || r.mode === filter.mode);
    return {
      teenStopActive: this.isTeenStopActive(filter),
      ageConflicts: this.ageConflicts.filter(matches),
      ncmecEscalations: this.ncmecReports.filter(matches),
    };
  }
}
