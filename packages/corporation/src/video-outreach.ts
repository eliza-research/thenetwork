import { RealClock, type Clock } from "../../core/src/clock.ts";
import {
  canConnectCall,
  canDeliverAiDisclosure,
  canEndCall,
  canHaltCallOnOptOut,
  canMeterCallCost,
  canScheduleCall,
  canStartRecording,
  enabled as videoOutreachEnabled,
  initial as initialVideoCallSession,
  inv as videoOutreachInv,
  maxCallBudgetCents,
  outreachSecuritiesCompliant,
  step as stepVideoOutreach,
  type Event as VideoOutreachEvent,
  type OutreachKind,
  type RelationshipKind,
  type VideoCallPhase,
  type VideoCallSession,
} from "../../core/src/generated/corpVideoOutreach.ts";
import { LeakGuard } from "../../core/src/guard.ts";
import { AgeAuthority, type AgeEvidence } from "./age-authority.ts";
import {
  corpServiceRequest,
  type CorpHttpClientOptions,
  type CorpHttpResponse,
  type CorpPaginationParams,
  type CorpRequestOptions,
} from "./http.ts";

export {
  maxCallBudgetCents,
  outreachSecuritiesCompliant,
  videoOutreachInv,
  type OutreachKind,
  type RelationshipKind,
  type VideoCallPhase,
  type VideoCallSession,
  type VideoOutreachEvent,
};

export type VideoAvatarProvider = "livekit" | "simli" | "tavus" | "recall";

export const DEFAULT_AI_DISCLOSURE_TEXT =
  "Notice (EU AI Act Art. 50 / CA SB 1001): You are speaking with an autonomous AI representative of The Network.";

const AI_DISCLOSURE_REQUIREMENT_RE =
  /\b(?:ai|artificial intelligence|autonomous|automated)\b.*\b(?:representative|agent|assistant|avatar|system|bot)\b|\b(?:speaking|interacting|talking)\s+with\s+(?:an?\s+)?(?:ai|artificial intelligence|autonomous|automated)\b/i;

/**
 * Validates that upfront disclosure text is non-empty and explicitly informs the participant
 * that they are interacting with an AI / autonomous representative (EU AI Act Art. 50 / CA SB 1001).
 */
export function isValidAiDisclosureNotice(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 16) return false;
  return AI_DISCLOSURE_REQUIREMENT_RE.test(trimmed);
}

function normalizeSuppressionKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9@+]+/g, "");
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

export interface ManagedVideoCall {
  callId: string;
  provider: VideoAvatarProvider;
  counterpartyName: string;
  counterpartyId?: string;
  counterpartyContact?: string;
  disclosureText?: string;
  state: VideoCallSession;
  transcript: VideoTranscriptEntry[];
  toolCalls: VideoToolCallEntry[];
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
}

export type VideoOutreachResult<T> =
  | ({ ok: true } & T)
  | { ok: false; code: string; reason: string; leakReasons?: readonly string[] };

export class VideoOutreachEngine {
  private readonly clock: Clock;
  private readonly ageAuthority: AgeAuthority;
  private readonly leakGuard: LeakGuard;
  private readonly calls = new Map<string, ManagedVideoCall>();
  private readonly suppressionKeys = new Set<string>();
  private seq = 0;

  constructor(opts: VideoOutreachEngineOptions = {}) {
    this.clock = opts.clock ?? new RealClock();
    this.ageAuthority = opts.ageAuthority ?? new AgeAuthority({ clock: this.clock });
    this.leakGuard = opts.leakGuard ?? new LeakGuard({ canaryShapes: true });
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
    const c = this.calls.get(callId);
    return c
      ? {
          ...c,
          state: { ...c.state },
          transcript: [...c.transcript],
          toolCalls: [...c.toolCalls],
        }
      : undefined;
  }

  listCalls(): ManagedVideoCall[] {
    return [...this.calls.values()].map((c) => this.getCall(c.callId)!);
  }

  scheduleCall(input: ScheduleVideoCallInput): VideoOutreachResult<{ call: ManagedVideoCall }> {
    const ageCheck = this.ageAuthority.assertAdultSubject(
      { personId: input.counterpartyId, statedAge: input.recipientAge },
      input.ageEvidence,
      "Disclosed AI video outreach",
    );
    if (!ageCheck.ok) {
      const code = ageCheck.code === "MINOR_EXCLUDED" ? "MINOR_OUTREACH_PROHIBITED" : ageCheck.code;
      return { ok: false, code, reason: ageCheck.reason };
    }

    const suppressed =
      input.onSuppressionList ||
      this.isSuppressed(input.counterpartyName) ||
      this.isSuppressed(input.counterpartyId) ||
      this.isSuppressed(input.counterpartyContact);
    if (suppressed) {
      return {
        ok: false,
        code: "SUPPRESSION_LIST_BLOCKED",
        reason: `Counterparty '${input.counterpartyName}' is on the suppression list.`,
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
    if (input.callId !== undefined && this.calls.has(input.callId)) {
      return {
        ok: false,
        code: "DUPLICATE_CALL_ID",
        reason: `Video call '${input.callId}' already exists.`,
      };
    }

    const nowMs = this.clock.now();
    const callId = input.callId ?? this.nextFreeId("vid_call", (id) => this.calls.has(id));
    const call: ManagedVideoCall = {
      callId,
      provider: input.provider ?? "simli",
      counterpartyName: input.counterpartyName,
      ...(input.counterpartyId ? { counterpartyId: input.counterpartyId } : {}),
      ...(input.counterpartyContact ? { counterpartyContact: input.counterpartyContact } : {}),
      state: stepVideoOutreach(initialVideoCallSession, ev),
      transcript: [],
      toolCalls: [],
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    this.calls.set(callId, call);
    return { ok: true, call: this.getCall(callId)! };
  }

  deliverDisclosure(
    callId: string,
    disclosureText = DEFAULT_AI_DISCLOSURE_TEXT,
  ): VideoOutreachResult<{ call: ManagedVideoCall }> {
    const call = this.calls.get(callId);
    if (!call) {
      return { ok: false, code: "CALL_NOT_FOUND", reason: `Unknown call '${callId}'.` };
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
        reason: "EU AI Act Art. 50 / CA SB 1001 disclosure must be non-empty and explicitly identify the AI representative.",
      };
    }

    const ev: VideoOutreachEvent = { type: "deliverAiDisclosure", disclosureNoticeValid };
    if (!canDeliverAiDisclosure(call.state, disclosureNoticeValid) || !videoOutreachEnabled(call.state, ev)) {
      return {
        ok: false,
        code: "DISCLOSURE_NOT_ALLOWED",
        reason: `Cannot deliver upfront AI disclosure in phase '${call.state.phase}'.`,
      };
    }
    const nowMs = this.clock.now();
    call.state = stepVideoOutreach(call.state, ev);
    call.disclosureText = disclosureText;
    call.transcript.push({
      id: this.nextId("trn"),
      speaker: "avatar",
      text: disclosureText,
      atMs: nowMs,
    });
    call.updatedAtMs = nowMs;
    return { ok: true, call: this.getCall(callId)! };
  }

  connectCall(callId: string, initialCostCents = 0): VideoOutreachResult<{ call: ManagedVideoCall }> {
    const call = this.calls.get(callId);
    if (!call) {
      return { ok: false, code: "CALL_NOT_FOUND", reason: `Unknown call '${callId}'.` };
    }
    if (!call.state.aiDisclosed) {
      return {
        ok: false,
        code: "AI_DISCLOSURE_REQUIRED",
        reason: "Upfront EU AI Act Art. 50 / CA SB 1001 disclosure must be delivered before connecting.",
      };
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
    call.updatedAtMs = this.clock.now();
    return { ok: true, call: this.getCall(callId)! };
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
    call.state = stepVideoOutreach(call.state, ev);
    call.updatedAtMs = this.clock.now();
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

  meterCost(callId: string, deltaCents: number): VideoOutreachResult<{ call: ManagedVideoCall }> {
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
