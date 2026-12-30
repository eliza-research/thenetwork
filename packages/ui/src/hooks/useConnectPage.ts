import { useEffect, useRef, useState } from "react";
import { signInMove, signInStart, type StepSignIn } from "@thenetwork/core/rules/oneStepPage";
import {
  completeGoogleSourceConnect,
  type ConnectedSourceSummary,
  disconnectConnectedSource,
  GOOGLE_DEFAULT_CAPABILITIES,
  GOOGLE_DEFAULT_SYNC_MODE,
  readConnectedSources,
  startGoogleSourceConnect,
  startIdentityCheck,
} from "../api/connect.ts";
import { createSignIn, emptySignInFields, type SignInFields, type SignInHandlers } from "./stepSignIn.ts";

export interface ConnectOptions {
  siteKey: string;
}

export type ConnectScreen = "Opening" | "SignIn" | "NotMember" | "Held" | "UnderAge" | "Ready" | "Unreachable";

/** `?check=id`: the link in the conversation asks for the ID check. `?check=done`: the check sent the member back. */
export type IdentityCheckStep = "NotAsked" | "Asked" | "Returned";

export interface ConnectController extends SignInFields, Omit<SignInHandlers, "readMode"> {
  screen: ConnectScreen;
  signIn: StepSignIn;
  siteKey: string;
  busy: boolean;
  error?: string;
  notice?: string;
  sources: ConnectedSourceSummary[];
  identityCheck: IdentityCheckStep;
  onStartIdentityCheck: () => void;
  onConnectGoogle: () => void;
  onDisconnect: (sourceId: string) => void;
}

type ConnectData = SignInFields & {
  screen: ConnectScreen;
  signIn: StepSignIn;
  busy: boolean;
  error?: string;
  notice?: string;
  sources: ConnectedSourceSummary[];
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

function readIdentityCheckFromUrl(): IdentityCheckStep {
  if (typeof window === "undefined") return "NotAsked";
  const check = new URLSearchParams(window.location.search).get("check");
  return check === "id" ? "Asked" : check === "done" ? "Returned" : "NotAsked";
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
  };
  const [data, setData] = useState(start);
  const current = useRef(start);
  const [identityCheck] = useState(readIdentityCheckFromUrl);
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
            callbackNotice = "Google connected.";
          } else {
            callbackError = "Could not finish connecting Google. Tap Connect Google to try again.";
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

      patch({
        screen: "Ready",
        busy: false,
        error: callbackError,
        ...(callbackNotice ? { notice: callbackNotice } : {}),
        sources: loaded.sources,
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
      onStartIdentityCheck: async () => {
        patch({ busy: true, error: undefined });
        const res = await startIdentityCheck(`${window.location.origin}/connect?check=done`);
        if (!res.ok) return patch({ busy: false, error: "Could not start the ID check. Please try again later." });
        window.location.assign(res.url);
      },
      onDisconnect: async (sourceId: string) => {
        patch({ busy: true, error: undefined, notice: undefined });
        const ok = await disconnectConnectedSource(sourceId);
        if (!ok) {
          patch({ busy: false, error: "Could not disconnect right now. Please try again." });
          return;
        }
        patch({ notice: "Google disconnected." });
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
    identityCheck,
    phone: data.phone,
    code: data.code,
    phoneShown: data.phoneShown,
    retryMinutes: data.retryMinutes,
    checkRound: data.checkRound,
    ...actions.signIn,
    onStartIdentityCheck: () => void actions.onStartIdentityCheck(),
    onConnectGoogle: () => void actions.onConnectGoogle(),
    onDisconnect: (id: string) => void actions.onDisconnect(id),
  };
}
