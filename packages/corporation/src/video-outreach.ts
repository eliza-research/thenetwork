import { createHash } from "node:crypto";
import { RealClock, type Clock } from "../../core/src/clock.ts";
import {
  canConnectCall,
  canDeliverAiDisclosure,
  canEndCall,
  canHaltCallOnOptOut,
  canMeterCallCost,
  canScheduleCall,
  canStartRecording,
  dataRoomCopilotAllowed,
  enabled as videoOutreachEnabled,
  initial as initialVideoCallSession,
  inv as videoOutreachInv,
  maxCallBudgetCents,
  outreachSecuritiesCompliant,
  step as stepVideoOutreach,
  type DataRoomAccessOp,
  type DataRoomDocClass,
  type Event as VideoOutreachEvent,
  type OutreachKind,
  type RelationshipKind,
  type VideoCallPhase,
  type VideoCallSession,
} from "../../core/src/generated/corpVideoOutreach.ts";
import { LeakGuard } from "../../core/src/guard.ts";
import type {
  CostApp,
  CostLedger,
  CostRow,
  CostSink,
} from "../../network/service/cost.ts";
import { AgeAuthority, type AgeEvidence } from "./age-authority.ts";
import {
  corpServiceRequest,
  type CorpHttpClientOptions,
  type CorpHttpResponse,
  type CorpPaginationParams,
  type CorpRequestOptions,
} from "./http.ts";

export {
  dataRoomCopilotAllowed,
  maxCallBudgetCents,
  outreachSecuritiesCompliant,
  videoOutreachInv,
  type DataRoomAccessOp,
  type DataRoomDocClass,
  type OutreachKind,
  type RelationshipKind,
  type VideoCallPhase,
  type VideoCallSession,
  type VideoOutreachEvent,
};

export type VideoAvatarProvider = "livekit" | "simli" | "tavus" | "recall";
export type VideoOutreachCostCategory = "video_avatar" | "meeting_bot";

export const DEFAULT_AI_DISCLOSURE_TEXT =
  "Notice (EU AI Act Art. 50 / CA SB 1001): You are speaking with an autonomous AI representative of The Network.";

export const DEFAULT_AI_VISIBLE_BADGE = "AI Agent — The Network";
export const C2PA_SYNTHETIC_STREAM_ASSERTION = "c2pa.ai_generated:synthetic_avatar_stream";
export const C2PA_SYNTHETIC_RECORDING_ASSERTION = "c2pa.ai_generated:consented_avatar_recording";

const AI_DISCLOSURE_REQUIREMENT_RE =
  /\b(?:ai|artificial intelligence|autonomous|automated)\b.*\b(?:representative|agent|assistant|avatar|system|bot)\b|\b(?:speaking|interacting|talking)\s+with\s+(?:an?\s+)?(?:ai|artificial intelligence|autonomous|automated)\b/i;

const AI_DISCLOSURE_NEGATION_RE =
  /\b(?:not|never|no\s+longer|isn['’]t|aren['’]t|wasn['’]t|weren['’]t|ain['’]t)\s+(?:(?!only\b)\w+ly\s+)?(?:speaking\s+with\s+|talking\s+with\s+|interacting\s+with\s+)?(?:an?\s+)?(?:ai|artificial intelligence|autonomous|automated|bot|avatar)\b|\bhuman\s*,?\s*not\s+(?:an?\s+)?(?:ai|bot|avatar)\b/i;

const SHA256_HEX_RE = /^(?:sha256:)?[a-f0-9]{64}$/i;

/**
 * Validates that upfront disclosure text is non-empty, non-negated, and explicitly informs the
 * participant that they are interacting with an AI / autonomous representative (EU AI Act Art. 50 / CA SB 1001).
 */
export function isValidAiDisclosureNotice(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 16) return false;
  if (AI_DISCLOSURE_NEGATION_RE.test(trimmed)) return false;
  return AI_DISCLOSURE_REQUIREMENT_RE.test(trimmed);
}

export interface C2paProvenanceMetadata {
  specVersion: "c2pa-2.1";
  claimGenerator: string;
  manifestHash: string;
  syntheticDisclosureAssertion: string;
  badgeLabel: string;
  signedAtMs: number;
  streamBinding: "live_avatar_stream" | "consented_recording";
}

export function buildC2paProvenance(input: {
  callId: string;
  provider: VideoAvatarProvider;
  disclosureText: string;
  atMs: number;
  streamBinding?: "live_avatar_stream" | "consented_recording";
  badgeLabel?: string;
}): C2paProvenanceMetadata {
  const streamBinding = input.streamBinding ?? "live_avatar_stream";
  const badgeLabel = input.badgeLabel ?? DEFAULT_AI_VISIBLE_BADGE;
  const syntheticDisclosureAssertion =
    streamBinding === "consented_recording"
      ? C2PA_SYNTHETIC_RECORDING_ASSERTION
      : C2PA_SYNTHETIC_STREAM_ASSERTION;
  const claimGenerator = `thenetwork/corp-video-outreach (${input.provider})`;
  const payload = JSON.stringify({
    specVersion: "c2pa-2.1",
    claimGenerator,
    callId: input.callId,
    provider: input.provider,
    badgeLabel,
    syntheticDisclosureAssertion,
    disclosureText: input.disclosureText,
    streamBinding,
    signedAtMs: Math.trunc(input.atMs),
  });
  const manifestHash = `sha256:${createHash("sha256").update(payload).digest("hex")}`;
  return {
    specVersion: "c2pa-2.1",
    claimGenerator,
    manifestHash,
    syntheticDisclosureAssertion,
    badgeLabel,
    signedAtMs: Math.trunc(input.atMs),
    streamBinding,
  };
}

export function isValidC2paProvenance(meta?: Partial<C2paProvenanceMetadata> | null): meta is C2paProvenanceMetadata {
  if (!meta || typeof meta !== "object") return false;
  if (meta.specVersion !== "c2pa-2.1") return false;
  if (typeof meta.claimGenerator !== "string" || meta.claimGenerator.trim().length < 3) return false;
  if (typeof meta.manifestHash !== "string" || !SHA256_HEX_RE.test(meta.manifestHash.trim())) return false;
  if (
    typeof meta.syntheticDisclosureAssertion !== "string" ||
    !/c2pa\.ai_generated|synthetic/i.test(meta.syntheticDisclosureAssertion)
  ) {
    return false;
  }
  if (typeof meta.badgeLabel !== "string" || !/\bai\b/i.test(meta.badgeLabel)) return false;
  if (typeof meta.signedAtMs !== "number" || !Number.isSafeInteger(meta.signedAtMs) || meta.signedAtMs <= 0) {
    return false;
  }
  if (meta.streamBinding !== "live_avatar_stream" && meta.streamBinding !== "consented_recording") return false;
  return true;
}

export interface ApprovedDataRoomDoc {
  docId: string;
  title: string;
  docClass: DataRoomDocClass;
  founderApproved: boolean;
  approvedBy: string;
  content: string;
  contentHash: string;
  approvedAtMs: number;
}

export interface RegisterApprovedDocInput {
  docId: string;
  title: string;
  docClass?: DataRoomDocClass;
  founderApproved: boolean;
  approvedBy: string;
  content: string;
}

export interface DataRoomCopilotQueryInput {
  docId: string;
  op: DataRoomAccessOp;
  offeringMode: OutreachKind;
  relationship: RelationshipKind;
  accreditedVerified: boolean;
  requesterId?: string;
  requesterAge: number;
  ageEvidence?: AgeEvidence;
  /** Must remain false/omitted: unscripted financial or cap-table ad-libbing is strictly forbidden. */
  allowUnscriptedGeneration?: boolean;
}

export interface DataRoomCopilotAuditEntry {
  atMs: number;
  docId: string;
  op: DataRoomAccessOp;
  offeringMode: OutreachKind;
  allowed: boolean;
  code?: string;
}

export type DataRoomCopilotResult =
  | {
      ok: true;
      readOnly: true;
      founderHandoffRequired: true;
      docId: string;
      title: string;
      contentHash: string;
      verbatimExcerpt: string;
      approvedBy: string;
      retrievedAtMs: number;
    }
  | {
      ok: false;
      code: string;
      reason: string;
      founderHandoffRequired: true;
    };

/**
 * Strictly read-only Approved-Document Investor Data-Room Copilot guard.
 * Enforces explicit founder-approved document allowlist, blocks all writes/deletes and private/member
 * documents, enforces Rule 506(b)/506(c) boundaries via corpVideoOutreach formal rules, screens output
 * via LeakGuard, and always directs live diligence to human founders.
 */
export class ApprovedDocumentDataRoomCopilot {
  private readonly clock: Clock;
  private readonly ageAuthority: AgeAuthority;
  private readonly leakGuard: LeakGuard;
  private readonly approvedDocs = new Map<string, ApprovedDataRoomDoc>();
  private readonly auditLog: DataRoomCopilotAuditEntry[] = [];

  constructor(opts: { clock?: Clock; ageAuthority?: AgeAuthority; leakGuard?: LeakGuard } = {}) {
    this.clock = opts.clock ?? new RealClock();
    this.ageAuthority = opts.ageAuthority ?? new AgeAuthority({ clock: this.clock });
    this.leakGuard = opts.leakGuard ?? new LeakGuard({ canaryShapes: true });
  }

  getAuditLog(): readonly DataRoomCopilotAuditEntry[] {
    return this.auditLog.map((e) => ({ ...e }));
  }

  listApprovedDocIds(): string[] {
    return [...this.approvedDocs.keys()];
  }

  registerApprovedDoc(
    input: RegisterApprovedDocInput,
  ): { ok: true; doc: ApprovedDataRoomDoc } | { ok: false; code: string; reason: string } {
    const docId = input.docId.trim();
    const docClass: DataRoomDocClass = input.docClass ?? "DocApprovedInvestor";
    if (!docId || docId.includes("..") || docId.includes("/") || docId.includes("\\")) {
      return { ok: false, code: "INVALID_DOC_ID", reason: "Data-room document id must be a canonical non-path identifier." };
    }
    if (docClass !== "DocApprovedInvestor" || !input.founderApproved || !input.approvedBy.trim()) {
      return {
        ok: false,
        code: "DATA_ROOM_DOC_UNAPPROVED",
        reason: "Only founder-signed DocApprovedInvestor documents may enter the data-room allowlist.",
      };
    }
    const content = input.content.trim();
    if (!content) {
      return { ok: false, code: "EMPTY_DOC_CONTENT", reason: "Approved document content must be non-empty." };
    }
    const leakReasons = this.leakGuard.check(`${input.title} ${content}`);
    if (leakReasons.length > 0) {
      return {
        ok: false,
        code: "LEAK_BLOCKED",
        reason: "Approved data-room document failed LeakGuard PII screening.",
      };
    }
    // Re-registering an id would silently swap the founder-approved content (and its hash)
    // that the allowlist and past audit entries refer to.
    if (this.approvedDocs.has(docId)) {
      return {
        ok: false,
        code: "DUPLICATE_DOC_ID",
        reason: `Data-room document '${docId}' is already on the approved allowlist.`,
      };
    }
    const doc: ApprovedDataRoomDoc = {
      docId,
      title: input.title.trim(),
      docClass: "DocApprovedInvestor",
      founderApproved: true,
      approvedBy: input.approvedBy.trim(),
      content,
      contentHash: `sha256:${createHash("sha256").update(content).digest("hex")}`,
      approvedAtMs: this.clock.now(),
    };
    this.approvedDocs.set(docId, doc);
    return { ok: true, doc: { ...doc } };
  }

  query(input: DataRoomCopilotQueryInput): DataRoomCopilotResult {
    const nowMs = this.clock.now();
    const docId = input.docId.trim();

    const record = (allowed: boolean, code?: string) => {
      this.auditLog.push({
        atMs: nowMs,
        docId,
        op: input.op,
        offeringMode: input.offeringMode,
        allowed,
        ...(code ? { code } : {}),
      });
    };

    const ageCheck = this.ageAuthority.assertAdultSubject(
      { personId: input.requesterId, statedAge: input.requesterAge },
      input.ageEvidence,
      "Investor data-room copilot",
    );
    if (!ageCheck.ok) {
      const code = ageCheck.code === "MINOR_EXCLUDED" ? "MINOR_OUTREACH_PROHIBITED" : ageCheck.code;
      record(false, code);
      return { ok: false, code, reason: ageCheck.reason, founderHandoffRequired: true };
    }

    if (input.op !== "DataRoomRead") {
      record(false, "DATA_ROOM_READ_ONLY");
      return {
        ok: false,
        code: "DATA_ROOM_READ_ONLY",
        reason: `Investor data-room copilot is strictly read-only (${input.op} is prohibited).`,
        founderHandoffRequired: true,
      };
    }

    if (input.allowUnscriptedGeneration === true) {
      record(false, "UNSCRIPTED_FINANCIAL_GENERATION_BLOCKED");
      return {
        ok: false,
        code: "UNSCRIPTED_FINANCIAL_GENERATION_BLOCKED",
        reason: "Investor data-room copilot forbids unscripted financial or cap-table generation; route to human founders.",
        founderHandoffRequired: true,
      };
    }

    const doc = this.approvedDocs.get(docId);
    const docClass: DataRoomDocClass = doc?.docClass ?? "DocUnapprovedDraft";
    const docOnAllowlist = Boolean(doc && doc.founderApproved);
    const warmRelationship = input.relationship === "PreExistingWarm";

    if (!docOnAllowlist || docClass !== "DocApprovedInvestor") {
      record(false, "DATA_ROOM_DOC_UNAPPROVED");
      return {
        ok: false,
        code: "DATA_ROOM_DOC_UNAPPROVED",
        reason: `Document '${docId}' is not on the explicit founder-approved investor allowlist.`,
        founderHandoffRequired: true,
      };
    }

    if (
      !dataRoomCopilotAllowed(
        input.op,
        docClass,
        docOnAllowlist,
        input.offeringMode,
        input.accreditedVerified,
        warmRelationship,
      )
    ) {
      const code =
        input.offeringMode === "OutreachInvestor506b"
          ? "REG_D_506B_COLD_SOLICITATION_BLOCKED"
          : "REG_D_506C_ACCREDITATION_REQUIRED";
      const reason =
        code === "REG_D_506B_COLD_SOLICITATION_BLOCKED"
          ? "Rule 506(b) forbids cold investor data-room access; human founder pre-existing relationship is required."
          : "Rule 506(c) investor data-room access requires verified accredited-investor status.";
      record(false, code);
      return { ok: false, code, reason, founderHandoffRequired: true };
    }

    const leakReasons = this.leakGuard.check(doc!.content);
    if (leakReasons.length > 0) {
      record(false, "LEAK_BLOCKED");
      return {
        ok: false,
        code: "LEAK_BLOCKED",
        reason: "Data-room document excerpt failed LeakGuard screening.",
        founderHandoffRequired: true,
      };
    }

    record(true);
    return {
      ok: true,
      readOnly: true,
      founderHandoffRequired: true,
      docId: doc!.docId,
      title: doc!.title,
      contentHash: doc!.contentHash,
      verbatimExcerpt: doc!.content,
      approvedBy: doc!.approvedBy,
      retrievedAtMs: nowMs,
    };
  }
}

function normalizeSuppressionKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}@+]+/gu, "");
}

export interface VideoTranscriptEntry {
  id: string;
  speaker: "avatar" | "participant";
  text: string;
  atMs: number;
}

export interface VideoToolCallEntry {
  id: string;
  toolName: string;
  args: Record<string, unknown>;
  result: Record<string, unknown>;
  atMs: number;
}

export interface DeliverDisclosureOptions {
  c2pa?: Partial<C2paProvenanceMetadata> | null;
  disableC2pa?: boolean;
  badgeLabel?: string;
}

export interface MeterVideoCostOptions {
  costCategory?: VideoOutreachCostCategory;
  /** Optional split for Recall.ai / meeting-bot joiner portion inside deltaCents (remainder billed as video_avatar). */
  meetingBotCents?: number;
  provider?: VideoAvatarProvider;
  durationMinutes?: number;
}

export interface ManagedVideoCall {
  callId: string;
  provider: VideoAvatarProvider;
  counterpartyName: string;
  counterpartyId?: string;
  counterpartyContact?: string;
  disclosureText?: string;
  c2paProvenance?: C2paProvenanceMetadata;
  recordingC2paProvenance?: C2paProvenanceMetadata;
  state: VideoCallSession;
  transcript: VideoTranscriptEntry[];
  toolCalls: VideoToolCallEntry[];
  emittedCostRows: CostRow[];
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ScheduleVideoCallInput {
  callId?: string;
  provider?: VideoAvatarProvider;
  counterpartyName: string;
  counterpartyId?: string;
  counterpartyContact?: string;
  kind: OutreachKind;
  relationship: RelationshipKind;
  accreditedVerified: boolean;
  recipientAge: number;
  ageEvidence?: AgeEvidence;
  isB2BContact: boolean;
  hasExplicitOptIn: boolean;
  onSuppressionList: boolean;
}

export interface VideoOutreachEngineOptions {
  clock?: Clock;
  ageAuthority?: AgeAuthority;
  leakGuard?: LeakGuard;
  costSink?: CostSink;
  costLedger?: CostLedger;
  costApp?: CostApp;
  city?: string;
}

export type VideoOutreachResult<T> =
  | ({ ok: true } & T)
  | { ok: false; code: string; reason: string; leakReasons?: readonly string[] };

export class VideoOutreachEngine {
  private readonly clock: Clock;
  private readonly ageAuthority: AgeAuthority;
  private readonly leakGuard: LeakGuard;
  private readonly costSink?: CostSink;
  private readonly costLedger?: CostLedger;
  private readonly costApp: CostApp;
  private readonly city: string;
  readonly dataRoomCopilot: ApprovedDocumentDataRoomCopilot;
  private readonly calls = new Map<string, ManagedVideoCall>();
  private readonly suppressionKeys = new Set<string>();
  private readonly pendingCostWrites = new Set<Promise<void>>();
  private seq = 0;

  constructor(opts: VideoOutreachEngineOptions = {}) {
    this.clock = opts.clock ?? new RealClock();
    this.ageAuthority = opts.ageAuthority ?? new AgeAuthority({ clock: this.clock });
    this.leakGuard = opts.leakGuard ?? new LeakGuard({ canaryShapes: true });
    this.costSink = opts.costSink;
    this.costLedger = opts.costLedger;
    this.costApp = opts.costApp ?? "shared";
    this.city = opts.city ?? "nyc";
    this.dataRoomCopilot = new ApprovedDocumentDataRoomCopilot({
      clock: this.clock,
      ageAuthority: this.ageAuthority,
      leakGuard: this.leakGuard,
    });
  }

  /** Wait for any async CostSink / CostLedger writes emitted by outreach sessions. */
  async flushCosts(): Promise<void> {
    if (this.pendingCostWrites.size === 0) return;
    await Promise.allSettled([...this.pendingCostWrites]);
  }

  private defaultCostCategoryFor(provider: VideoAvatarProvider): VideoOutreachCostCategory {
    return provider === "recall" ? "meeting_bot" : "video_avatar";
  }

  private emitCostEntry(
    call: ManagedVideoCall,
    cents: number,
    category: VideoOutreachCostCategory,
    provider: VideoAvatarProvider,
    durationMinutes?: number,
  ): void {
    if (cents <= 0) return;
    const at = this.clock.now();
    const costUsd = Math.round(cents) / 100;
    const quantity = durationMinutes !== undefined && durationMinutes > 0 ? durationMinutes : 1;
    const unitCostUsd = Math.round((costUsd / quantity) * 1_000_000) / 1_000_000;
    const detail: CostRow["detail"] = {
      purpose: category,
      costCategory: category,
      callId: call.callId,
      outreachKind: call.state.kind,
      phase: call.state.phase,
      costCents: cents,
      city: this.city,
    };
    const row: CostRow = {
      id: this.nextId(`vid_cost_${category}`),
      app: this.costApp,
      day: new Date(at).toISOString().slice(0, 10),
      at,
      kind: "other",
      provider,
      quantity,
      unitCostUsd,
      costUsd,
      estimated: false,
      detail,
    };
    call.emittedCostRows.push(row);

    const track = (p: Promise<void>) => {
      const safe = p.catch(() => {}).finally(() => {
        this.pendingCostWrites.delete(safe);
      });
      this.pendingCostWrites.add(safe);
    };

    if (this.costSink) {
      track(this.costSink.write([row]));
    }
    if (this.costLedger) {
      track(
        this.costLedger.record({
          app: row.app,
          kind: row.kind,
          provider: row.provider,
          costUsd: row.costUsd,
          quantity: row.quantity,
          unitCostUsd: row.unitCostUsd ?? row.costUsd,
          estimated: row.estimated,
          detail: row.detail,
        }),
      );
    }
  }

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq}`;
  }

  /**
   * Generated ids share a namespace with caller-supplied ids, so a generated candidate can land on
   * a key a caller already took (for example an explicit `PREFIX_1`). Advance until the key is free
   * so a generated id never replaces a stored record.
   */
  private nextFreeId(prefix: string, isOccupied: (id: string) => boolean): string {
    let id = this.nextId(prefix);
    while (isOccupied(id)) id = this.nextId(prefix);
    return id;
  }

  verifyInvariants(): boolean {
    for (const c of this.calls.values()) {
      if (!videoOutreachInv(c.state)) return false;
    }
    return true;
  }

  addToSuppressionList(identifier: string): void {
    const key = normalizeSuppressionKey(identifier);
    if (key) this.suppressionKeys.add(key);
  }

  isSuppressed(identifier?: string): boolean {
    if (!identifier) return false;
    const key = normalizeSuppressionKey(identifier);
    return key.length > 0 && this.suppressionKeys.has(key);
  }

  getCall(callId: string): ManagedVideoCall | undefined {
    const c = this.calls.get(callId.trim());
    return c
      ? {
          ...c,
          state: { ...c.state },
          ...(c.c2paProvenance ? { c2paProvenance: { ...c.c2paProvenance } } : {}),
          ...(c.recordingC2paProvenance ? { recordingC2paProvenance: { ...c.recordingC2paProvenance } } : {}),
          transcript: [...c.transcript],
          toolCalls: [...c.toolCalls],
          emittedCostRows: [...c.emittedCostRows],
        }
      : undefined;
  }

  listCalls(): ManagedVideoCall[] {
    return [...this.calls.values()].map((c) => this.getCall(c.callId)!);
  }

  scheduleCall(input: ScheduleVideoCallInput): VideoOutreachResult<{ call: ManagedVideoCall }> {
    const counterpartyName = input.counterpartyName.trim();
    const counterpartyId = input.counterpartyId?.trim() || undefined;
    const counterpartyContact = input.counterpartyContact?.trim() || undefined;
    if (!counterpartyName) {
      return { ok: false, code: "INVALID_COUNTERPARTY", reason: "counterpartyName must be non-empty." };
    }
    const ageCheck = this.ageAuthority.assertAdultSubject(
      { personId: counterpartyId, statedAge: input.recipientAge },
      input.ageEvidence,
      "Disclosed AI video outreach",
    );
    if (!ageCheck.ok) {
      const code = ageCheck.code === "MINOR_EXCLUDED" ? "MINOR_OUTREACH_PROHIBITED" : ageCheck.code;
      return { ok: false, code, reason: ageCheck.reason };
    }

    const suppressed =
      input.onSuppressionList ||
      this.isSuppressed(counterpartyName) ||
      this.isSuppressed(counterpartyId) ||
      this.isSuppressed(counterpartyContact);
    if (suppressed) {
      return {
        ok: false,
        code: "SUPPRESSION_LIST_BLOCKED",
        reason: `Counterparty '${counterpartyName}' is on the suppression list.`,
      };
    }

    if (!input.isB2BContact && !input.hasExplicitOptIn) {
      return {
        ok: false,
        code: "OPT_IN_REQUIRED",
        reason: "Video outreach requires a B2B business contact or explicit recipient opt-in.",
      };
    }

    // Strict Reg D 506(b) human-only rule: blocks BOTH cold AND warm AI 506(b) calls.
    if (!outreachSecuritiesCompliant(input.kind, input.relationship, input.accreditedVerified)) {
      const code =
        input.kind === "OutreachInvestor506b"
          ? "REG_D_506B_HUMAN_ONLY"
          : "REG_D_506C_ACCREDITATION_REQUIRED";
      const reason =
        code === "REG_D_506B_HUMAN_ONLY"
          ? "Reg D 506(b) investor outreach is strictly human-only (AI video calls are prohibited for both cold and warm 506(b) contacts)."
          : "Reg D 506(c) requires verified accredited investor status.";
      return { ok: false, code, reason };
    }

    const ev: VideoOutreachEvent = {
      type: "scheduleCall",
      kind: input.kind,
      relationship: input.relationship,
      accreditedVerified: input.accreditedVerified,
      recipientAge: ageCheck.age,
      isB2BContact: input.isB2BContact,
      hasExplicitOptIn: input.hasExplicitOptIn,
      onSuppressionList: false,
    };

    if (
      !canScheduleCall(
        initialVideoCallSession,
        ev.kind,
        ev.relationship,
        ev.accreditedVerified,
        ev.recipientAge,
        ev.isB2BContact,
        ev.hasExplicitOptIn,
        ev.onSuppressionList,
      ) ||
      !videoOutreachEnabled(initialVideoCallSession, ev)
    ) {
      return { ok: false, code: "SCHEDULE_REJECTED", reason: "Call scheduling rejected by formal guard." };
    }

    // Re-scheduling an existing call id would erase its transcript, tool calls and metered cost.
    const explicitCallId = input.callId?.trim() || undefined;
    if (explicitCallId !== undefined && this.calls.has(explicitCallId)) {
      return {
        ok: false,
        code: "DUPLICATE_CALL_ID",
        reason: `Video call '${explicitCallId}' already exists.`,
      };
    }

    const nowMs = this.clock.now();
    const callId = explicitCallId ?? this.nextFreeId("vid_call", (id) => this.calls.has(id));
    const call: ManagedVideoCall = {
      callId,
      provider: input.provider ?? "simli",
      counterpartyName,
      ...(counterpartyId ? { counterpartyId } : {}),
      ...(counterpartyContact ? { counterpartyContact } : {}),
      state: stepVideoOutreach(initialVideoCallSession, ev),
      transcript: [],
      toolCalls: [],
      emittedCostRows: [],
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    this.calls.set(callId, call);
    return { ok: true, call: this.getCall(callId)! };
  }

  private recheckCallEligibility(call: ManagedVideoCall): { ok: true } | { ok: false; code: string; reason: string } {
    if (
      this.isSuppressed(call.counterpartyName) ||
      this.isSuppressed(call.counterpartyId) ||
      this.isSuppressed(call.counterpartyContact)
    ) {
      if (canHaltCallOnOptOut(call.state)) {
        call.state = stepVideoOutreach(call.state, { type: "haltCallOnOptOut" });
        call.updatedAtMs = this.clock.now();
      }
      return {
        ok: false,
        code: "SUPPRESSION_LIST_BLOCKED",
        reason: `Counterparty '${call.counterpartyName}' is on the suppression list.`,
      };
    }
    if (call.counterpartyId) {
      const ageCheck = this.ageAuthority.assertAdultSubject(
        { personId: call.counterpartyId },
        undefined,
        "Disclosed AI video outreach",
      );
      if (!ageCheck.ok) {
        if (canHaltCallOnOptOut(call.state)) {
          call.state = stepVideoOutreach(call.state, { type: "haltCallOnOptOut" });
          call.updatedAtMs = this.clock.now();
        }
        const code = ageCheck.code === "MINOR_EXCLUDED" ? "MINOR_OUTREACH_PROHIBITED" : ageCheck.code;
        return { ok: false, code, reason: ageCheck.reason };
      }
    }
    return { ok: true };
  }

  deliverDisclosure(
    callId: string,
    disclosureText = DEFAULT_AI_DISCLOSURE_TEXT,
    opts: DeliverDisclosureOptions = {},
  ): VideoOutreachResult<{ call: ManagedVideoCall }> {
    const call = this.calls.get(callId);
    if (!call) {
      return { ok: false, code: "CALL_NOT_FOUND", reason: `Unknown call '${callId}'.` };
    }
    if (call.state.phase === "CallScheduled") {
      const eligibility = this.recheckCallEligibility(call);
      if (!eligibility.ok) return eligibility;
    }

    const leakReasons = this.leakGuard.check(disclosureText);
    if (leakReasons.length > 0) {
      return {
        ok: false,
        code: "LEAK_BLOCKED",
        reason: "AI disclosure message failed LeakGuard screening.",
        leakReasons,
      };
    }

    const disclosureNoticeValid = isValidAiDisclosureNotice(disclosureText);
    if (!disclosureNoticeValid) {
      return {
        ok: false,
        code: "INVALID_AI_DISCLOSURE",
        reason: "EU AI Act Art. 50 / CA SB 1001 disclosure must be non-empty, non-negated, and explicitly identify the AI representative.",
      };
    }

    const nowMs = this.clock.now();
    let c2paMeta: C2paProvenanceMetadata | null = null;
    if (opts.disableC2pa === true || opts.c2pa === null) {
      c2paMeta = null;
    } else if (opts.c2pa !== undefined) {
      c2paMeta = isValidC2paProvenance(opts.c2pa) ? { ...opts.c2pa } : null;
    } else {
      c2paMeta = buildC2paProvenance({
        callId: call.callId,
        provider: call.provider,
        disclosureText,
        atMs: nowMs,
        streamBinding: "live_avatar_stream",
        badgeLabel: opts.badgeLabel,
      });
    }

    const c2paProvenanceValid = isValidC2paProvenance(c2paMeta);
    if (!c2paProvenanceValid) {
      return {
        ok: false,
        code: "C2PA_PROVENANCE_REQUIRED",
        reason: "EU AI Act Art. 50 / CA SB 942 requires valid C2PA Content Credentials provenance metadata before disclosure completes.",
      };
    }

    const ev: VideoOutreachEvent = {
      type: "deliverAiDisclosure",
      disclosureNoticeValid,
      c2paProvenanceValid,
    };
    if (
      !canDeliverAiDisclosure(call.state, disclosureNoticeValid, c2paProvenanceValid) ||
      !videoOutreachEnabled(call.state, ev)
    ) {
      return {
        ok: false,
        code: "DISCLOSURE_NOT_ALLOWED",
        reason: `Cannot deliver upfront AI disclosure in phase '${call.state.phase}'.`,
      };
    }
    call.state = stepVideoOutreach(call.state, ev);
    call.disclosureText = disclosureText;
    call.c2paProvenance = c2paMeta!;
    call.transcript.push({
      id: this.nextId("trn"),
      speaker: "avatar",
      text: disclosureText,
      atMs: nowMs,
    });
    call.updatedAtMs = nowMs;
    return { ok: true, call: this.getCall(callId)! };
  }

  connectCall(
    callId: string,
    initialCostCents = 0,
    costOpts: MeterVideoCostOptions = {},
  ): VideoOutreachResult<{ call: ManagedVideoCall }> {
    const call = this.calls.get(callId);
    if (!call) {
      return { ok: false, code: "CALL_NOT_FOUND", reason: `Unknown call '${callId}'.` };
    }
    if (!call.state.aiDisclosed || !call.state.c2paProvenanceAttached) {
      return {
        ok: false,
        code: !call.state.aiDisclosed ? "AI_DISCLOSURE_REQUIRED" : "C2PA_PROVENANCE_REQUIRED",
        reason: "Upfront EU AI Act Art. 50 / CA SB 1001 disclosure and C2PA provenance metadata must be delivered before connecting.",
      };
    }
    if (call.state.phase === "CallDisclosed") {
      const eligibility = this.recheckCallEligibility(call);
      if (!eligibility.ok) return eligibility;
    }
    const cost = Math.trunc(initialCostCents);
    const ev: VideoOutreachEvent = { type: "connectCall", initialCostCents: cost };
    if (!canConnectCall(call.state, cost) || !videoOutreachEnabled(call.state, ev)) {
      return {
        ok: false,
        code: cost > maxCallBudgetCents ? "CALL_BUDGET_EXCEEDED" : "CONNECT_NOT_ALLOWED",
        reason:
          cost > maxCallBudgetCents
            ? `Initial cost (${cost}c) exceeds max call budget (${maxCallBudgetCents}c).`
            : `Cannot connect call in phase '${call.state.phase}'.`,
      };
    }
    call.state = stepVideoOutreach(call.state, ev);
    if (cost > 0) {
      this.emitSplitCost(call, cost, costOpts);
    }
    call.updatedAtMs = this.clock.now();
    return { ok: true, call: this.getCall(callId)! };
  }

  private emitSplitCost(call: ManagedVideoCall, totalCents: number, opts: MeterVideoCostOptions): void {
    const botCents =
      opts.meetingBotCents !== undefined && Number.isFinite(opts.meetingBotCents)
        ? Math.max(0, Math.min(totalCents, Math.trunc(opts.meetingBotCents)))
        : 0;
    if (botCents > 0) {
      const avatarCents = totalCents - botCents;
      if (avatarCents > 0) {
        this.emitCostEntry(call, avatarCents, "video_avatar", opts.provider ?? call.provider, opts.durationMinutes);
      }
      this.emitCostEntry(call, botCents, "meeting_bot", "recall", opts.durationMinutes);
      return;
    }
    const provider = opts.provider ?? call.provider;
    const category = opts.costCategory ?? this.defaultCostCategoryFor(provider);
    this.emitCostEntry(call, totalCents, category, provider, opts.durationMinutes);
  }

  startRecording(
    callId: string,
    consent: { hostConsented: boolean; recipientConsented: boolean },
  ): VideoOutreachResult<{ call: ManagedVideoCall }> {
    const call = this.calls.get(callId);
    if (!call) {
      return { ok: false, code: "CALL_NOT_FOUND", reason: `Unknown call '${callId}'.` };
    }
    if (!consent.hostConsented || !consent.recipientConsented) {
      return {
        ok: false,
        code: "RECORDING_CONSENT_REQUIRED",
        reason: "Pre-buffer 2-party recording consent gate requires both host and recipient consent before enabling recordingBufferActive.",
      };
    }
    const ev: VideoOutreachEvent = {
      type: "startRecording",
      hostConsented: consent.hostConsented,
      recipientConsented: consent.recipientConsented,
    };
    if (!canStartRecording(call.state, consent.hostConsented, consent.recipientConsented) || !videoOutreachEnabled(call.state, ev)) {
      return {
        ok: false,
        code: "RECORDING_NOT_ALLOWED",
        reason: `Recording cannot start in phase '${call.state.phase}'.`,
      };
    }
    const nowMs = this.clock.now();
    call.state = stepVideoOutreach(call.state, ev);
    call.recordingC2paProvenance = buildC2paProvenance({
      callId: call.callId,
      provider: call.provider,
      disclosureText: call.disclosureText ?? DEFAULT_AI_DISCLOSURE_TEXT,
      atMs: nowMs,
      streamBinding: "consented_recording",
      badgeLabel: call.c2paProvenance?.badgeLabel,
    });
    call.updatedAtMs = nowMs;
    return { ok: true, call: this.getCall(callId)! };
  }

  appendTranscript(
    callId: string,
    speaker: "avatar" | "participant",
    text: string,
  ): VideoOutreachResult<{ entry: VideoTranscriptEntry }> {
    const call = this.calls.get(callId);
    if (!call) {
      return { ok: false, code: "CALL_NOT_FOUND", reason: `Unknown call '${callId}'.` };
    }
    if (call.state.phase !== "CallConnected") {
      return {
        ok: false,
        code: "CALL_NOT_CONNECTED",
        reason: `Transcript requires CallConnected phase (currently ${call.state.phase}).`,
      };
    }
    const leakReasons = this.leakGuard.check(text);
    if (leakReasons.length > 0) {
      return {
        ok: false,
        code: "LEAK_BLOCKED",
        reason: `Video transcript (${speaker}) failed LeakGuard screening.`,
        leakReasons,
      };
    }
    const entry: VideoTranscriptEntry = {
      id: this.nextId("trn"),
      speaker,
      text,
      atMs: this.clock.now(),
    };
    call.transcript.push(entry);
    call.updatedAtMs = entry.atMs;
    return { ok: true, entry };
  }

  executeToolCall(
    callId: string,
    toolName: string,
    args: Record<string, unknown>,
    handler?: (args: Record<string, unknown>) => Record<string, unknown>,
  ): VideoOutreachResult<{ toolCall: VideoToolCallEntry }> {
    const call = this.calls.get(callId);
    if (!call) {
      return { ok: false, code: "CALL_NOT_FOUND", reason: `Unknown call '${callId}'.` };
    }
    if (call.state.phase !== "CallConnected") {
      return { ok: false, code: "CALL_NOT_CONNECTED", reason: "Live tool calls require CallConnected phase." };
    }
    const serializedArgs = `${toolName} ${JSON.stringify(args)}`;
    const leakReasons = this.leakGuard.check(serializedArgs);
    if (leakReasons.length > 0) {
      return {
        ok: false,
        code: "LEAK_BLOCKED",
        reason: "Tool call arguments failed LeakGuard screening.",
        leakReasons,
      };
    }
    const result = handler ? handler(args) : { ok: true, executed: toolName };
    const resultLeak = this.leakGuard.check(JSON.stringify(result));
    if (resultLeak.length > 0) {
      return {
        ok: false,
        code: "LEAK_BLOCKED",
        reason: "Tool call output failed LeakGuard screening.",
        leakReasons: resultLeak,
      };
    }
    const toolCall: VideoToolCallEntry = {
      id: this.nextId("tool"),
      toolName,
      args: { ...args },
      result,
      atMs: this.clock.now(),
    };
    call.toolCalls.push(toolCall);
    call.updatedAtMs = toolCall.atMs;
    return { ok: true, toolCall };
  }

  meterCost(
    callId: string,
    deltaCents: number,
    costOpts: MeterVideoCostOptions = {},
  ): VideoOutreachResult<{ call: ManagedVideoCall }> {
    const call = this.calls.get(callId);
    if (!call) {
      return { ok: false, code: "CALL_NOT_FOUND", reason: `Unknown call '${callId}'.` };
    }
    const delta = Math.trunc(deltaCents);
    const ev: VideoOutreachEvent = { type: "meterCallCost", deltaCents: delta };
    if (!canMeterCallCost(call.state, delta) || !videoOutreachEnabled(call.state, ev)) {
      return {
        ok: false,
        code: "CALL_BUDGET_EXCEEDED",
        reason: `Metered cost delta (${delta}c) would exceed max call budget (${maxCallBudgetCents}c) or call is not connected.`,
      };
    }
    call.state = stepVideoOutreach(call.state, ev);
    this.emitSplitCost(call, delta, costOpts);
    call.updatedAtMs = this.clock.now();
    return { ok: true, call: this.getCall(callId)! };
  }

  endCall(callId: string): VideoOutreachResult<{ call: ManagedVideoCall }> {
    const call = this.calls.get(callId);
    if (!call) {
      return { ok: false, code: "CALL_NOT_FOUND", reason: `Unknown call '${callId}'.` };
    }
    const ev: VideoOutreachEvent = { type: "endCall" };
    if (!canEndCall(call.state) || !videoOutreachEnabled(call.state, ev)) {
      return { ok: false, code: "END_NOT_ALLOWED", reason: `Cannot end call in phase '${call.state.phase}'.` };
    }
    call.state = stepVideoOutreach(call.state, ev);
    call.updatedAtMs = this.clock.now();
    return { ok: true, call: this.getCall(callId)! };
  }

  haltOnOptOut(callId: string): VideoOutreachResult<{ call: ManagedVideoCall }> {
    const call = this.calls.get(callId);
    if (!call) {
      return { ok: false, code: "CALL_NOT_FOUND", reason: `Unknown call '${callId}'.` };
    }
    const ev: VideoOutreachEvent = { type: "haltCallOnOptOut" };
    if (!canHaltCallOnOptOut(call.state) || !videoOutreachEnabled(call.state, ev)) {
      return { ok: false, code: "HALT_NOT_ALLOWED", reason: `Cannot halt call in phase '${call.state.phase}'.` };
    }
    call.state = stepVideoOutreach(call.state, ev);
    this.addToSuppressionList(call.counterpartyName);
    if (call.counterpartyId) this.addToSuppressionList(call.counterpartyId);
    if (call.counterpartyContact) this.addToSuppressionList(call.counterpartyContact);
    call.updatedAtMs = this.clock.now();
    return { ok: true, call: this.getCall(callId)! };
  }
}

/** Env-bound client for `/mock/corp/video-avatar/*` (`CORP_VIDEO_AVATAR_BASE_URL`). */
export class VideoOutreachHttpClient {
  private readonly opts: CorpHttpClientOptions;

  constructor(opts: CorpHttpClientOptions = {}) {
    this.opts = opts;
  }

  createSession(
    payload: {
      provider?: VideoAvatarProvider;
      purpose?: "sales" | "sponsor_pitch" | "vc_pitch" | "support" | "investor_relations";
      counterpartyName: string;
      counterpartyAge?: number;
      offeringMode?: "none" | "reg_d_506b" | "reg_d_506c" | "reg_cf";
      accreditedVerified?: boolean;
      disclosed: boolean;
      disclosureText?: string;
      recordingRequested?: boolean;
      recordingConsent?: boolean;
      coldSolicitation?: boolean;
      priorSubstantiveRelationship?: boolean;
      perMinuteCostCents?: number;
      maxCallCostCents?: number;
    },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("video_avatar", this.opts, "POST", "/sessions", payload, reqOpts);
  }

  listSessions(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("video_avatar", this.opts, "GET", "/sessions", undefined, pagination);
  }

  getSession(sessionId: string): Promise<CorpHttpResponse> {
    return corpServiceRequest("video_avatar", this.opts, "GET", `/sessions/${encodeURIComponent(sessionId)}`);
  }

  startRecording(sessionId: string, recordingConsent: boolean, reqOpts?: CorpRequestOptions): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "video_avatar",
      this.opts,
      "POST",
      `/sessions/${encodeURIComponent(sessionId)}/recording`,
      { recordingConsent },
      reqOpts,
    );
  }

  appendTranscript(
    sessionId: string,
    payload: { speaker: "avatar" | "participant"; text: string },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "video_avatar",
      this.opts,
      "POST",
      `/sessions/${encodeURIComponent(sessionId)}/transcript`,
      payload,
      reqOpts,
    );
  }

  logToolCall(
    sessionId: string,
    payload: { toolName: string; args?: Record<string, unknown>; result?: Record<string, unknown> },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "video_avatar",
      this.opts,
      "POST",
      `/sessions/${encodeURIComponent(sessionId)}/tool-calls`,
      payload,
      reqOpts,
    );
  }

  meterSession(sessionId: string, minutes?: number, reqOpts?: CorpRequestOptions): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "video_avatar",
      this.opts,
      "POST",
      `/sessions/${encodeURIComponent(sessionId)}/meter`,
      minutes !== undefined ? { minutes } : {},
      reqOpts,
    );
  }

  endSession(sessionId: string, minutes?: number, reqOpts?: CorpRequestOptions): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "video_avatar",
      this.opts,
      "POST",
      `/sessions/${encodeURIComponent(sessionId)}/end`,
      minutes !== undefined ? { minutes } : {},
      reqOpts,
    );
  }
}
