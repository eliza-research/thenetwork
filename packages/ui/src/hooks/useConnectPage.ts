import { useEffect, useRef, useState } from "react";
import { signInMove, signInStart, type StepSignIn } from "@thenetwork/core/rules/oneStepPage";
import {
  type ConnectedSourceSummary,
  type ConnectSyncMode,
  decideSuggestionBatch,
  disconnectConnectedSource,
  type GoogleCapability,
  type PendingBatchSummary,
  readConnectedSources,
  readSuggestionBatch,
  startGoogleSourceConnect,
  type SuggestionBatchView,
  updateConnectedSourceSyncMode,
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
  syncMode: ConnectSyncMode;
  selectedSuggestions: Record<string, { checked: boolean; scope: "matchable" | "agent_private"; value: string }>;
  onSyncModeChange: (mode: ConnectSyncMode) => void;
  onConnectGoogle: () => void;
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
  syncMode: ConnectSyncMode;
  selectedSuggestions: Record<string, { checked: boolean; scope: "matchable" | "agent_private"; value: string }>;
};

export function useConnectPage({ siteKey }: ConnectOptions): ConnectController {
  const start: ConnectData = {
    ...emptySignInFields,
    screen: "Opening",
    signIn: signInStart,
    busy: false,
    sources: [],
    pendingBatches: [],
    activeBatch: null,
    syncMode: "manual_once",
    selectedSuggestions: {},
  };
  const [data, setData] = useState(start);
  const current = useRef(start);

  const [actions] = useState(() => {
    const commit = (next: ConnectData) => {
      current.current = next;
      setData(next);
    };
    const patch = (fields: Partial<ConnectData>) => commit({ ...current.current, ...fields });

    const loadState = async () => {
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

      const google = loaded.sources.find((s) => s.provider === "google");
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
      const connectedNotice = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("connected") === "google"
        ? "Google connected. Review any suggestions below before saving them."
        : undefined;
      if (connectedNotice && typeof window !== "undefined") {
        window.history.replaceState(window.history.state, "", window.location.pathname);
      }
      patch({
        screen: "Ready",
        busy: false,
        error: undefined,
        ...(connectedNotice ? { notice: connectedNotice } : {}),
        sources: loaded.sources,
        pendingBatches: loaded.pendingBatches,
        activeBatch,
        syncMode: google?.syncMode ?? current.current.syncMode,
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
      onSyncModeChange: (syncMode: ConnectSyncMode) => {
        patch({ syncMode, error: undefined });
        const google = current.current.sources.find((s) => s.provider === "google" && s.status === "connected");
        if (google) {
          void updateConnectedSourceSyncMode(google.id, syncMode).then((ok) => {
            if (ok) patch({ notice: "Sync preference saved." });
          });
        }
      },
      onConnectGoogle: async () => {
        patch({ busy: true, error: undefined, notice: undefined });
        const syncMode = current.current.syncMode;
        const capabilities: GoogleCapability[] = syncMode === "scheduling_freebusy"
          ? ["google.calendar.read"]
          : ["google.calendar.read", "google.gmail.triage"];
        const res = await startGoogleSourceConnect({ capabilities, syncMode });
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
    syncMode: data.syncMode,
    selectedSuggestions: data.selectedSuggestions,
    phone: data.phone,
    code: data.code,
    phoneShown: data.phoneShown,
    retryMinutes: data.retryMinutes,
    checkRound: data.checkRound,
    ...actions.signIn,
    onSyncModeChange: actions.onSyncModeChange,
    onConnectGoogle: () => void actions.onConnectGoogle(),
    onDisconnect: (id: string) => void actions.onDisconnect(id),
    onToggleSuggestion: actions.onToggleSuggestion,
    onScopeChange: actions.onScopeChange,
    onValueChange: actions.onValueChange,
    onConfirmSuggestions: () => void actions.onConfirmSuggestions(),
  };
}
