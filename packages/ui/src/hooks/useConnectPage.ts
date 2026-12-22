import { useEffect, useRef, useState } from "react";
import { signInMove, signInStart, type StepSignIn } from "@thenetwork/core/rules/oneStepPage";
import {
  completeGoogleSourceConnect,
  type ConnectedSourceSummary,
  decideSuggestionBatch,
  disconnectConnectedSource,
  GOOGLE_DEFAULT_CAPABILITIES,
  GOOGLE_DEFAULT_SYNC_MODE,
  type PendingBatchSummary,
  readConnectedSources,
  readSuggestionBatch,
  startGoogleSourceConnect,
  type SuggestionBatchView,
  syncGoogleSource,
} from "../api/connect.ts";
import { createSignIn, emptySignInFields, type SignInFields, type SignInHandlers } from "./stepSignIn.ts";

export interface ConnectOptions {
  siteKey: string;
}

export type ConnectScreen = "Opening" | "SignIn" | "NotMember" | "Held" | "UnderAge" | "Ready" | "Unreachable";

export interface ConnectController extends SignInFields, Omit<SignInHandlers, "readMode"> {
  screen: ConnectScreen;
  signIn: StepSignIn;
  siteKey: string;
  busy: boolean;
  error?: string;
  notice?: string;
  sources: ConnectedSourceSummary[];
  pendingBatches: PendingBatchSummary[];
  activeBatch: SuggestionBatchView | null;
  selectedSuggestions: Record<string, { checked: boolean; scope: "matchable" | "agent_private"; value: string }>;
  onConnectGoogle: () => void;
  onSyncNow: () => void;
  onDisconnect: (sourceId: string) => void;
  onToggleSuggestion: (id: string, checked: boolean) => void;
  onScopeChange: (id: string, scope: "matchable" | "agent_private") => void;
  onValueChange: (id: string, value: string) => void;
  onConfirmSuggestions: () => void;
}

type ConnectData = SignInFields & {
  screen: ConnectScreen;
  signIn: StepSignIn;
  busy: boolean;
  error?: string;
  notice?: string;
  sources: ConnectedSourceSummary[];
  pendingBatches: PendingBatchSummary[];
  activeBatch: SuggestionBatchView | null;
  selectedSuggestions: Record<string, { checked: boolean; scope: "matchable" | "agent_private"; value: string }>;
};

interface PendingGoogleCallback {
  connectionId?: string;
}

function readGoogleCallbackFromUrl(): PendingGoogleCallback | null {
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(window.location.search);
  const connected = params.get("connected") === "google" || params.get("google_connected") === "true";
  if (!connected) return null;
  const rawConnId = (params.get("connection_id") ?? params.get("connectionId") ?? "").trim();
  return rawConnId ? { connectionId: rawConnId } : {};
}

function browserTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

export function useConnectPage({ siteKey }: ConnectOptions): ConnectController {
  const start: ConnectData = {
    ...emptySignInFields,
    screen: "Opening",
    signIn: signInStart,
    busy: false,
    sources: [],
    pendingBatches: [],
    activeBatch: null,
    selectedSuggestions: {},
  };
  const [data, setData] = useState(start);
  const current = useRef(start);
  const pendingCallback = useRef<PendingGoogleCallback | null>(readGoogleCallbackFromUrl());

  const [actions] = useState(() => {
    const commit = (next: ConnectData) => {
      current.current = next;
      setData(next);
    };
    const patch = (fields: Partial<ConnectData>) => commit({ ...current.current, ...fields });

    const loadState = async () => {
      let callbackNotice: string | undefined;
      let callbackError: string | undefined;
      const cb = pendingCallback.current;
      if (cb) {
        const completed = await completeGoogleSourceConnect({
          ...(cb.connectionId ? { connectionId: cb.connectionId } : {}),
          timezone: browserTimeZone(),
        });
        if (!completed.ok && completed.error === "unauthorized") {
          // Keep callback params until member completes phone sign-in.
        } else {
          pendingCallback.current = null;
          if (typeof window !== "undefined") {
            window.history.replaceState(window.history.state, "", window.location.pathname);
          }
          if (completed.ok) {
            if (completed.suggestionCount > 0) {
              callbackNotice = `Google connected. Review ${completed.suggestionCount} new suggestion${completed.suggestionCount === 1 ? "" : "s"} below.`;
            } else if (completed.scanError) {
              callbackNotice = "Google connected. Tap Sync now anytime to pull Gmail & Calendar suggestions.";
            } else {
              callbackNotice = "Google connected. We'll keep syncing Gmail & Calendar updates automatically.";
            }
          } else {
            callbackError = "Google returned, but we couldn't finish connecting. Tap Connect Google to try again.";
          }
        }
      }

      const loaded = await readConnectedSources();
      if (loaded.kind === "signed_out") {
        patch({ screen: "SignIn", busy: false, error: undefined });
        await readMode();
        return;
      }
      if (loaded.kind === "not_member") return patch({ screen: "NotMember", busy: false });
      if (loaded.kind === "held") return patch({ screen: "Held", busy: false });
      if (loaded.kind === "under_age") return patch({ screen: "UnderAge", busy: false });
      if (loaded.kind === "unreachable") return patch({ screen: "Unreachable", busy: false });

      let activeBatch: SuggestionBatchView | null = null;
      const selectedSuggestions: ConnectData["selectedSuggestions"] = {};
      const firstBatch = loaded.pendingBatches[0];
      if (firstBatch) {
        activeBatch = await readSuggestionBatch(firstBatch.batchId);
        for (const item of activeBatch?.suggestions ?? []) {
          // Nothing is pre-selected; the member explicitly confirms every item.
          selectedSuggestions[item.id] = { checked: false, scope: item.scope, value: item.value };
        }
      }
      patch({
        screen: "Ready",
        busy: false,
        error: callbackError,
        ...(callbackNotice ? { notice: callbackNotice } : {}),
        sources: loaded.sources,
        pendingBatches: loaded.pendingBatches,
        activeBatch,
        selectedSuggestions,
      });
    };

    const { readMode, ...signIn } = createSignIn({
      siteKey,
      returnPath: "/connect",
      move: (attempt) => {
        const nextSignIn = signInMove(current.current.signIn, attempt);
        patch({ signIn: nextSignIn });
        return nextSignIn;
      },
      fields: () => current.current,
      patch,
      afterVerified: loadState,
    });

    return {
      open: loadState,
      signIn,
      onConnectGoogle: async () => {
        patch({ busy: true, error: undefined, notice: undefined });
        const res = await startGoogleSourceConnect({
          capabilities: [...GOOGLE_DEFAULT_CAPABILITIES],
          syncMode: GOOGLE_DEFAULT_SYNC_MODE,
        });
        if (!res.ok) {
          patch({
            busy: false,
            error: res.error === "google_connect_unavailable"
              ? "Google connection isn't configured on this environment yet."
              : "Could not start Google connection. Please try again.",
          });
          return;
        }
        window.location.assign(res.url);
      },
      onSyncNow: async () => {
        patch({ busy: true, error: undefined, notice: undefined });
        const res = await syncGoogleSource({ timezone: browserTimeZone() });
        if (!res.ok) {
          patch({
            busy: false,
            error: res.error === "not_connected"
              ? "Google isn't connected yet. Tap Connect Google to link your account."
              : "Could not sync Google right now. Please try again.",
          });
          return;
        }
        patch({
          notice: res.suggestionCount > 0
            ? `Found ${res.suggestionCount} new suggestion${res.suggestionCount === 1 ? "" : "s"} from Gmail & Calendar to review below.`
            : res.scanError
              ? "Google is connected, but we couldn't refresh suggestions just now. Please try again shortly."
              : "Synced with Google. No new suggestions right now.",
        });
        await loadState();
      },
      onDisconnect: async (sourceId: string) => {
        patch({ busy: true, error: undefined, notice: undefined });
        const ok = await disconnectConnectedSource(sourceId);
        if (!ok) {
          patch({ busy: false, error: "Could not disconnect right now. Please try again." });
          return;
        }
        patch({ notice: "Disconnected and removed unconfirmed suggestions." });
        await loadState();
      },
      onToggleSuggestion: (id: string, checked: boolean) => {
        const cur = current.current.selectedSuggestions[id];
        if (!cur) return;
        patch({
          selectedSuggestions: { ...current.current.selectedSuggestions, [id]: { ...cur, checked } },
          error: undefined,
        });
      },
      onScopeChange: (id: string, scope: "matchable" | "agent_private") => {
        const cur = current.current.selectedSuggestions[id];
        if (!cur) return;
        patch({
          selectedSuggestions: { ...current.current.selectedSuggestions, [id]: { ...cur, scope } },
          error: undefined,
        });
      },
      onValueChange: (id: string, value: string) => {
        const cur = current.current.selectedSuggestions[id];
        if (!cur) return;
        patch({
          selectedSuggestions: { ...current.current.selectedSuggestions, [id]: { ...cur, value } },
          error: undefined,
        });
      },
      onConfirmSuggestions: async () => {
        const batch = current.current.activeBatch;
        if (!batch) return;
        patch({ busy: true, error: undefined, notice: undefined });
        const decisions = batch.suggestions.map((item) => {
          const sel = current.current.selectedSuggestions[item.id];
          if (sel?.checked) {
            const edited = sel.value.trim();
            return {
              suggestionId: item.id,
              action: "accept" as const,
              ...(edited && edited !== item.value ? { editedValue: edited } : {}),
              scope: sel.scope,
            };
          }
          return { suggestionId: item.id, action: "reject" as const };
        });
        const res = await decideSuggestionBatch(batch.id, batch.revision, decisions);
        if (!res.ok) {
          patch({ busy: false, error: "Could not save those choices. Refresh and try again." });
          return;
        }
        patch({
          notice: res.accepted.length
            ? `Saved ${res.accepted.length} confirmed item${res.accepted.length === 1 ? "" : "s"} to your profile.`
            : "Dismissed suggestions without saving anything.",
        });
        await loadState();
      },
    };
  });

  useEffect(() => {
    void actions.open();
  }, [actions]);

  return {
    screen: data.screen,
    signIn: data.signIn,
    siteKey,
    busy: data.busy,
    error: data.error,
    notice: data.notice,
    sources: data.sources,
    pendingBatches: data.pendingBatches,
    activeBatch: data.activeBatch,
    selectedSuggestions: data.selectedSuggestions,
    phone: data.phone,
    code: data.code,
    phoneShown: data.phoneShown,
    retryMinutes: data.retryMinutes,
    checkRound: data.checkRound,
    ...actions.signIn,
    onConnectGoogle: () => void actions.onConnectGoogle(),
    onSyncNow: () => void actions.onSyncNow(),
    onDisconnect: (id: string) => void actions.onDisconnect(id),
    onToggleSuggestion: actions.onToggleSuggestion,
    onScopeChange: actions.onScopeChange,
    onValueChange: actions.onValueChange,
    onConfirmSuggestions: () => void actions.onConfirmSuggestions(),
  };
}
