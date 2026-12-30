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

/** Parse a JSONL run log. A malformed line throws with its 1-based line number. */
export function parseRunLog(text: string): RunRecord[] {
  const records: RunRecord[] = [];
  const lines = text.replace(/^\uFEFF/, "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (e) {
      throw new Error(`run log line ${i + 1}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof (parsed as { type?: unknown }).type !== "string") {
      throw new Error(`run log line ${i + 1}: not a run record`);
    }
    records.push(parsed as RunRecord);
  }
  return records;
}

