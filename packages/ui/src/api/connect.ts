// Minimal typed client for the 1-tap /connect Google source & staged suggestion review flow.
import { call } from "./client.ts";

export type ConnectSyncMode = "manual_once" | "continuous_proposals" | "scheduling_freebusy";
export type GoogleCapability = "google.calendar.read" | "google.gmail.triage";

export const GOOGLE_DEFAULT_CAPABILITIES: readonly GoogleCapability[] = [
  "google.calendar.read",
  "google.gmail.triage",
];
export const GOOGLE_DEFAULT_SYNC_MODE: ConnectSyncMode = "continuous_proposals";

export interface ConnectedSourceSummary {
  id: string;
  provider: string;
  scopes: string[];
  syncMode: ConnectSyncMode;
  status: "pending" | "connected" | "revoked" | "error";
  lastSyncedAt: string | null;
}

export interface PendingBatchSummary {
  batchId: string;
  app: string;
  revision: number;
  expiresAt: string;
  pendingCount: number;
}

export interface SuggestionItem {
  id: string;
  source: "gmail" | "google_calendar";
  observedAt: string;
  kind: "interest" | "goal" | "availability_pattern";
  value: string;
  tags: string[];
  confidence: number;
  scope: "agent_private" | "matchable";
}

export interface SuggestionBatchView {
  id: string;
  revision: number;
  expiresAt: string;
  suggestions: SuggestionItem[];
}

export type SourcesLoadAnswer =
  | { kind: "signed_out" }
  | { kind: "not_member" }
  | { kind: "held" }
  | { kind: "under_age" }
  | { kind: "unreachable" }
  | { kind: "ok"; sources: ConnectedSourceSummary[]; pendingBatches: PendingBatchSummary[] };

export async function readConnectedSources(): Promise<SourcesLoadAnswer> {
  const answer = await call("GET", "/api/sources");
  if (!answer.ok) {
    if (answer.error === "unauthorized") return { kind: "signed_out" };
    if (answer.error === "review") return { kind: "held" };
    if (answer.error === "under_age" || answer.error === "adults_only") return { kind: "under_age" };
    return { kind: "unreachable" };
  }
  if (answer.data.held === true) return { kind: "held" };
  if (answer.data.hasAccount === false) return { kind: "not_member" };
  if (answer.data.adultsOnly === true) return { kind: "under_age" };
  const sources = Array.isArray(answer.data.sources) ? (answer.data.sources as ConnectedSourceSummary[]) : [];
  const pendingBatches = Array.isArray(answer.data.pendingBatches) ? (answer.data.pendingBatches as PendingBatchSummary[]) : [];
  return { kind: "ok", sources, pendingBatches };
}

export type GoogleSyncAnswer =
  | {
      ok: true;
      status: "connected";
      source: ConnectedSourceSummary | null;
      batchId: string | null;
      suggestionCount: number;
      scanError?: string;
    }
  | { ok: false; error: string };

export async function startGoogleSourceConnect(input?: {
  capabilities?: readonly GoogleCapability[];
  syncMode?: ConnectSyncMode;
}): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const answer = await call("POST", "/api/sources/google/start", {
    capabilities: input?.capabilities ?? [...GOOGLE_DEFAULT_CAPABILITIES],
    syncMode: input?.syncMode ?? GOOGLE_DEFAULT_SYNC_MODE,
  });
  if (!answer.ok) return { ok: false, error: answer.error };
  const url = typeof answer.data.url === "string" ? answer.data.url.trim() : "";
  if (!url) return { ok: false, error: "unknown" };
  let parsed: URL;
  try {
    parsed = new URL(url, window.location.href);
  } catch {
    return { ok: false, error: "unknown" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, error: "unknown" };
  }
  return { ok: true, url: parsed.href };
}

/** Starts the ID check of the signed-in member. The answer is the page of the check itself. */
export async function startIdentityCheck(returnUrl: string): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const answer = await call("POST", "/api/verify/identity/start", { returnUrl });
  if (!answer.ok) return { ok: false, error: answer.error };
  const url = answer.data.url;
  if (typeof url !== "string" || !URL.canParse(url)) return { ok: false, error: "unknown" };
  return { ok: true, url };
}

function parseGoogleSyncResponse(data: Record<string, unknown>): Extract<GoogleSyncAnswer, { ok: true }> {
  return {
    ok: true,
    status: "connected",
    source: data.source && typeof data.source === "object" && !Array.isArray(data.source)
      ? (data.source as ConnectedSourceSummary)
      : null,
    batchId: typeof data.batchId === "string" && data.batchId.trim() ? data.batchId : null,
    suggestionCount: typeof data.suggestionCount === "number" && Number.isFinite(data.suggestionCount) && data.suggestionCount >= 0
      ? Math.floor(data.suggestionCount)
      : 0,
    ...(typeof data.scanError === "string" && data.scanError ? { scanError: data.scanError } : {}),
  };
}

export async function completeGoogleSourceConnect(input: {
  connectionId?: string;
  timezone?: string;
}): Promise<GoogleSyncAnswer> {
  const answer = await call("POST", "/api/sources/google/complete", {
    ...(input.connectionId ? { connectionId: input.connectionId } : {}),
    ...(input.timezone ? { timezone: input.timezone } : {}),
  });
  if (!answer.ok) return { ok: false, error: answer.error };
  return parseGoogleSyncResponse(answer.data);
}

export async function syncGoogleSource(input?: {
  timezone?: string;
}): Promise<GoogleSyncAnswer> {
  const answer = await call("POST", "/api/sources/google/sync", {
    ...(input?.timezone ? { timezone: input.timezone } : {}),
  });
  if (!answer.ok) return { ok: false, error: answer.error };
  return parseGoogleSyncResponse(answer.data);
}

export async function disconnectConnectedSource(sourceId: string): Promise<boolean> {
  const cleanId = typeof sourceId === "string" ? sourceId.trim() : "";
  if (!cleanId) return false;
  const answer = await call("DELETE", `/api/sources/${encodeURIComponent(cleanId)}`);
  return answer.ok;
}

export async function readSuggestionBatch(batchId: string): Promise<SuggestionBatchView | null> {
  const cleanId = typeof batchId === "string" ? batchId.trim() : "";
  if (!cleanId) return null;
  const answer = await call("GET", `/api/profile-suggestions/${encodeURIComponent(cleanId)}`);
  if (!answer.ok || !answer.data.batch || typeof answer.data.batch !== "object" || Array.isArray(answer.data.batch)) {
    return null;
  }
  return answer.data.batch as SuggestionBatchView;
}

export async function decideSuggestionBatch(
  batchId: string,
  revision: number,
  decisions: Array<{ suggestionId: string; action: "accept" | "reject"; editedValue?: string; scope?: "agent_private" | "matchable" }>,
): Promise<{ ok: true; accepted: string[]; rejected: string[] } | { ok: false; error: string }> {
  const cleanId = typeof batchId === "string" ? batchId.trim() : "";
  if (!cleanId) return { ok: false, error: "invalid_batch_id" };
  const answer = await call("POST", `/api/profile-suggestions/${encodeURIComponent(cleanId)}/decide`, { revision, decisions });
  if (!answer.ok) return { ok: false, error: answer.error };
  return {
    ok: true,
    accepted: Array.isArray(answer.data.accepted) ? (answer.data.accepted as string[]) : [],
    rejected: Array.isArray(answer.data.rejected) ? (answer.data.rejected as string[]) : [],
  };
}
