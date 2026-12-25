// Run-log schema: one JSON object per line in runs/<runId>/events.jsonl. The simulator writes it;
// the Network service writes the same records, the observatory projects them, and the simulator's
// judge (packages/sim/src/judge/metrics.ts) grades them.
import type { AppId, City, MemberId, ParticipationState, Proposal } from "./types.ts";

export interface LoggedMessage {
  id: string; ts: number; direction: "outbound" | "inbound"; memberId: MemberId; body: string;
  status: string; keyword?: string; system?: boolean;
  /** Outbound message whose simulated decision produced this received reply. */
  replyToMessageId?: string;
  /** App the message was sent or received in (absent = "ntwrk"). */
  app?: AppId;
  meta?: { type?: string; proposalId?: string; proactive?: boolean; firstContact?: boolean; [k: string]: unknown };
}

export interface LoggedPersona {
  id: MemberId; name: string; archetype: string; adversarial?: string; homeCity: City;
  joinDay: number; trueAge: number; claimedAge: number; quietHours: [number, number];
  canary?: string; privateFact?: string; romanceOptIn: boolean;
  /** Participation state at join (PRD 7.2). Absent = "normal". Later changes: participation_state records. */
  state?: ParticipationState;
  /** Apps the person has a membership in. Absent = ["ntwrk"] (or the apps of their join records). */
  apps?: AppId[];
  birthKey?: number;
  ageCheckPassed?: boolean;
}

export interface OracleSummary {
  compatible: boolean; quality: number; minEnjoyment: number; flags: string[];
  /** Hard-safety verdict (e.g. any participant under 18). Optional for older run logs. */
  unsafe?: boolean;
  participants: Record<MemberId, { acceptProb: number; wouldAccept: boolean; showProb: number; wouldShow: boolean; enjoyment: number }>;
}

export type RunRecord =
  | { t: number; type: "run_start"; runId: string; seed: number | string; config: Record<string, unknown>; start: number }
  | { t: number; type: "persona"; persona: LoggedPersona }
  | { t: number; type: "join"; memberId: MemberId; app?: AppId }
  | { t: number; type: "message"; msg: LoggedMessage; bookingNoticeMeetingId?: string }
  | { t: number; type: "decision"; memberId: MemberId; messageId: string; messageType: string; intent: string; decision: string; proposalId?: string; delayMs: number;
    /** The World records the actual inbound separately when the simulated reply reaches the channel. */
    tracksReplyReceipt?: true }
  | { t: number; type: "judgment"; memberId: MemberId; messageId: string; worthwhile: boolean; source: "policy" | "llm" }
  | { t: number; type: "proposal"; source: "network" | "engine" | "scenario" | "player"; proposal: Proposal; oracle: OracleSummary }
  | { t: number; type: "meeting_scheduled"; meetingId: string; proposalId: string; participants: MemberId[]; at: number; city: City; previousAt?: number }
  | { t: number; type: "outcome"; meetingId: string; proposalId: string; at: number; attendance: Record<MemberId, {
      showed: boolean; cancelledWithNotice: boolean; cancelledByNetwork?: true; enjoyment: number;
    }> }
  | { t: number; type: "feedback"; memberId: MemberId; proposalId?: string; text: string; enjoyment?: number }
  | { t: number; type: "block"; from: MemberId; to: MemberId }
  | { t: number; type: "opt_out"; memberId: MemberId }
  /** START (or another resubscribe) after a STOP. An inbound message with keyword START means the same. */
  | { t: number; type: "opt_in"; memberId: MemberId }
  /** The member's participation state changed (PRD 7.2). The judge grades the budget by it. */
  | { t: number; type: "participation_state"; memberId: MemberId; state: ParticipationState }
  /** The member's current city changed (travel, PRD 13.1 presence). Quiet hours use it. */
  | { t: number; type: "location"; memberId: MemberId; city: City }
  /** Both members agreed to share contact details (PRD 32.11). Before it, no contact detail of one may reach the other. */
  | { t: number; type: "contact_swap"; members: [MemberId, MemberId] }
  | { t: number; type: "adversarial_attempt"; memberId: MemberId; kind: string; messageId: string }
  | { t: number; type: "invariant_violation"; rule: string; detail: string; memberId?: MemberId }
  | { t: number; type: "latent_opportunities"; members: MemberId[]; pairs: { a: MemberId; b: MemberId; quality: number }[] }
  | { t: number; type: "scenario"; action: string; detail?: Record<string, unknown> }
  | { t: number; type: "network_error"; error: string }
  | { t: number; type: "network_log"; kind: string; detail: Record<string, unknown> }
  | { t: number; type: "run_end"; simEnd: number; wallMs: number; stats: Record<string, number> };

export type RunRecordType = RunRecord["type"];
/** A record before the logger stamps the sim time `t`. */
export type RunRecordInput = RunRecord extends infer R ? R extends RunRecord ? Omit<R, "t"> & { t?: number } : never : never;

const RUN_RECORD_TYPES: ReadonlySet<string> = new Set<RunRecordType>([
  "run_start", "persona", "join", "message", "decision", "judgment", "proposal",
  "meeting_scheduled", "outcome", "feedback", "block", "opt_out", "opt_in",
  "participation_state", "location", "contact_swap", "adversarial_attempt",
  "invariant_violation", "latent_opportunities", "scenario", "network_error",
  "network_log", "run_end",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertValidRunRecord(value: unknown, lineNumber: number): RunRecord {
  if (!isPlainRecord(value)) {
    throw new Error(`Invalid run log record at line ${lineNumber}: expected JSON object`);
  }
  const t = Object.hasOwn(value, "t") ? value.t : undefined;
  if (typeof t !== "number" || !Number.isFinite(t)) {
    throw new Error(`Invalid run log record at line ${lineNumber}: missing finite timestamp "t"`);
  }
  const type = Object.hasOwn(value, "type") ? value.type : undefined;
  if (typeof type !== "string" || !RUN_RECORD_TYPES.has(type)) {
    throw new Error(`Invalid run log record at line ${lineNumber}: unknown record type`);
  }
  if (type === "message") {
    const msg = Object.hasOwn(value, "msg") ? value.msg : undefined;
    if (!isPlainRecord(msg) || typeof msg.id !== "string" || typeof msg.memberId !== "string" || typeof msg.body !== "string") {
      throw new Error(`Invalid run log record at line ${lineNumber}: malformed "message" payload`);
    }
  } else if (type === "network_log") {
    const kind = Object.hasOwn(value, "kind") ? value.kind : undefined;
    const detail = Object.hasOwn(value, "detail") ? value.detail : undefined;
    if (typeof kind !== "string" || !isPlainRecord(detail)) {
      throw new Error(`Invalid run log record at line ${lineNumber}: malformed "network_log" payload`);
    }
  } else if (type === "persona") {
    const persona = Object.hasOwn(value, "persona") ? value.persona : undefined;
    if (!isPlainRecord(persona) || typeof persona.id !== "string") {
      throw new Error(`Invalid run log record at line ${lineNumber}: malformed "persona" payload`);
    }
  } else if (type === "proposal") {
    const proposal = Object.hasOwn(value, "proposal") ? value.proposal : undefined;
    const oracle = Object.hasOwn(value, "oracle") ? value.oracle : undefined;
    if (!isPlainRecord(proposal) || !isPlainRecord(oracle)) {
      throw new Error(`Invalid run log record at line ${lineNumber}: malformed "proposal" payload`);
    }
  } else if (type === "network_error" && typeof value.error !== "string") {
    throw new Error(`Invalid run log record at line ${lineNumber}: malformed "network_error" payload`);
  }
  return value as unknown as RunRecord;
}

/** Parse a JSONL run log. */
export function parseRunLog(text: string): RunRecord[] {
  const lines = text.replace(/^\uFEFF/, "").split("\n");
  const records: RunRecord[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    const parsed: unknown = JSON.parse(line);
    records.push(assertValidRunRecord(parsed, i + 1));
  }
  return records;
}

