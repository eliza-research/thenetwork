import { twilioPreflight, twilioVerify } from "../../../packages/mock-services/src/services/twilio-verify.ts";
import type { TwilioVerificationRecord, TwilioVerifyState } from "../../../packages/mock-services/src/state.ts";
import { SimClock, type Clock } from "../../../packages/core/src/clock.ts";
import {
  createTwinServer,
  jsonResponse,
  NamespaceStore,
  type FaultRule,
  type TrafficRecorder,
  type TwinServer,
} from "../runtime.ts";

const VERIFY_OTP_TTL_MS = 10 * 60_000;

export type { TwilioVerificationRecord };

export interface TwilioVerifyTwinOptions {
  accountSid?: string;
  authToken?: string;
  serviceSid?: string;
  maxAttempts?: number;
  otpTtlMs?: number;
  rejectCustomFriendlyName?: boolean;
  clock?: Clock;
  traffic?: TrafficRecorder;
}

export interface TwilioVerifyTwin {
  readonly server: TwinServer;
  readonly accountSid: string;
  readonly authToken: string;
  readonly serviceSid: string;
  readonly baseUrl: string;
  fault(rule: FaultRule): void;
  clearFaults(): void;
  /** Toggle Twilio's 403/60204 rejection when CustomFriendlyName is supplied. */
  setRejectCustomFriendlyName(reject: boolean): void;
  /** Force the next generated OTP code (or clear to resume deterministic sequence). */
  setNextCode(code: string | undefined): void;
  /** Return the latest verification created for `e164` (or globally if omitted). */
  latestVerification(e164?: string): TwilioVerificationRecord | undefined;
  /** Return all stored verifications. */
  verifications(): readonly TwilioVerificationRecord[];
  reset(): void;
  stop(): Promise<void>;
}

export async function createTwilioVerifyTwin(opts: TwilioVerifyTwinOptions = {}): Promise<TwilioVerifyTwin> {
  const clock = opts.clock ?? new SimClock();
  const accountSid = opts.accountSid ?? "AC_TWIN_00000000000000000000000001";
  const authToken = opts.authToken ?? "twin-twilio-auth-token-secret";
  const serviceSid = opts.serviceSid ?? "VA_TWIN_00000000000000000000000001";
  const maxAttempts = opts.maxAttempts ?? 5;
  const otpTtlMs = opts.otpTtlMs ?? VERIFY_OTP_TTL_MS;
  const expectedBasic = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`;

  interface TwinState extends TwilioVerifyState {
    forcedNextCode: string | undefined;
    seq: number;
  }

  const store = new NamespaceStore<TwinState>(() => ({
    rejectCustomFriendlyName: opts.rejectCustomFriendlyName ?? false,
    forcedNextCode: undefined,
    seq: 1,
    records: [],
    bySid: new Map(),
  }));

  const generateCode = (st: TwinState): string => {
    if (st.forcedNextCode !== undefined) {
      const code = st.forcedNextCode;
      st.forcedNextCode = undefined;
      return code;
    }
    return String(100000 + ((st.seq * 13729) % 900000)).padStart(6, "0");
  };

  let server!: TwinServer;
  server = await createTwinServer({
    service: "twilio-verify",
    clock,
    traffic: opts.traffic,
    onReset: (ns) => store.reset(ns),
    listNamespaces: () => store.namespaces(),
    getState: (ns) => {
      const st = store.get(ns);
      return {
        service: "twilio-verify",
        namespace: ns ?? "default",
        recordedRequests: server.records().length,
        armedFaults: server.faults.list().length,
        verifications: st.records.length,
        pendingVerifications: st.records.filter((r) => r.status === "pending").length,
        approvedVerifications: st.records.filter((r) => r.status === "approved").length,
        rejectCustomFriendlyName: st.rejectCustomFriendlyName,
      };
    },
    handler: async ({ req, url, bodyText, namespace }) => {
      const auth = req.headers.get("authorization") ?? "";
      const challenge = { "www-authenticate": 'Basic realm="Twilio API"' };
      const service = /^\/v2\/Services\/(VA[A-Za-z0-9_-]+)$/.exec(url.pathname)?.[1];
      if (req.method === "GET" && service) {
        const result = twilioPreflight({ accountSid, authToken, serviceSid }, auth, { service });
        return jsonResponse(result.body, result.status, result.status === 401 ? challenge : undefined);
      }

      if (auth !== expectedBasic) {
        return jsonResponse(
          {
            code: 20003,
            message: "Authenticate",
            more_info: "https://www.twilio.com/docs/errors/20003",
            status: 401,
          },
          401,
          challenge,
        );
      }

      const match = /^\/v2\/Services\/([^/]+)\/(Verifications|VerificationCheck)$/.exec(url.pathname);
      if (req.method !== "POST" || !match) {
        return jsonResponse({ code: 20404, message: "The requested resource was not found", status: 404 }, 404);
      }

      const reqServiceSid = decodeURIComponent(match[1]!);
      const endpoint = match[2]!;
      if (reqServiceSid !== serviceSid) {
        return jsonResponse({ code: 20404, message: "Service not found", status: 404 }, 404);
      }

      const ct = (req.headers.get("content-type") ?? "").toLowerCase();
      if (!ct.includes("application/x-www-form-urlencoded")) {
        return jsonResponse({ code: 20001, message: "Expected application/x-www-form-urlencoded body", status: 400 }, 400);
      }

      const st = store.get(namespace);
      const result = twilioVerify({
        state: st,
        accountSid,
        serviceSid,
        endpoint,
        form: new URLSearchParams(bodyText),
        nowMs: clock.now(),
        ttlMs: otpTtlMs,
        maxAttempts,
        baseUrl: server.origin,
        nextSequence: () => st.seq++,
        nextCode: () => generateCode(st),
      });
      return jsonResponse(result.body, result.status);
    },
  });

  return {
    server,
    accountSid,
    authToken,
    serviceSid,
    baseUrl: server.origin,
    fault: (rule) => server.fault(rule),
    clearFaults: () => server.clearFaults(),
    setRejectCustomFriendlyName(reject) {
      store.defaultState.rejectCustomFriendlyName = reject;
    },
    setNextCode(code) {
      store.defaultState.forcedNextCode = code;
    },
    latestVerification(e164) {
      const records = store.defaultState.records;
      if (!e164) return records[records.length - 1];
      for (let i = records.length - 1; i >= 0; i--) {
        if (records[i]!.to === e164) return records[i];
      }
      return undefined;
    },
    verifications: () => [...store.defaultState.records],
    reset() {
      server.clearFaults();
      server.clearTraffic();
      store.reset();
    },
    stop: () => server.stop(),
  };
}
