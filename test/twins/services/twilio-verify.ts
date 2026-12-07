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

export interface TwilioVerificationRecord {
  sid: string;
  to: string;
  channel: string;
  customFriendlyName?: string;
  code: string;
  status: "pending" | "approved" | "canceled" | "expired";
  attempts: number;
  maxAttempts: number;
  createdAtMs: number;
  expiresAtMs: number;
}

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

  interface TwilioVerifyState {
    rejectCustomFriendlyName: boolean;
    forcedNextCode: string | undefined;
    seq: number;
    records: TwilioVerificationRecord[];
    bySid: Map<string, TwilioVerificationRecord>;
  }

  const store = new NamespaceStore<TwilioVerifyState>(() => ({
    rejectCustomFriendlyName: opts.rejectCustomFriendlyName ?? false,
    forcedNextCode: undefined,
    seq: 1,
    records: [],
    bySid: new Map(),
  }));

  const generateCode = (st: TwilioVerifyState): string => {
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
      const st = store.get(namespace);
      const auth = req.headers.get("authorization") ?? "";
      if (auth !== expectedBasic) {
        return jsonResponse(
          {
            code: 20003,
            message: "Authenticate",
            more_info: "https://www.twilio.com/docs/errors/20003",
            status: 401,
          },
          401,
          { "www-authenticate": 'Basic realm="Twilio API"' },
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

      const form = new URLSearchParams(bodyText);

      if (endpoint === "Verifications") {
        const to = form.get("To")?.trim() ?? "";
        const channel = form.get("Channel")?.trim() ?? "";
        const customFriendlyName = form.get("CustomFriendlyName")?.trim() || undefined;

        if (!to || !channel) {
          return jsonResponse({ code: 60200, message: "Invalid parameter: To and Channel are required", status: 400 }, 400);
        }

        if (customFriendlyName && st.rejectCustomFriendlyName) {
          return jsonResponse(
            {
              code: 60204,
              message: "Custom friendly name is not supported for this Verify Service",
              more_info: "https://www.twilio.com/docs/errors/60204",
              status: 403,
            },
            403,
          );
        }

        const sid = `VE${String(st.seq++).padStart(32, "0")}`;
        const code = generateCode(st);
        const createdAtMs = clock.now();
        const record: TwilioVerificationRecord = {
          sid,
          to,
          channel,
          ...(customFriendlyName ? { customFriendlyName } : {}),
          code,
          status: "pending",
          attempts: 0,
          maxAttempts,
          createdAtMs,
          expiresAtMs: createdAtMs + otpTtlMs,
        };
        st.records.push(record);
        st.bySid.set(sid, record);

        const createdIso = new Date(record.createdAtMs).toISOString();
        return jsonResponse(
          {
            sid: record.sid,
            service_sid: serviceSid,
            account_sid: accountSid,
            to: record.to,
            channel: record.channel,
            status: record.status,
            valid: false,
            amount: null,
            payee: null,
            sna_attempts_error_codes: [],
            send_code_attempts: [
              {
                attempt_sid: `VL${String(st.seq).padStart(32, "0")}`,
                channel: record.channel,
                time: createdIso,
              },
            ],
            lookup: {
              carrier: {
                error_code: null,
                name: "Twin Wireless",
                mobile_country_code: "310",
                mobile_network_code: "410",
                type: "mobile",
              },
            },
            date_created: createdIso,
            date_updated: createdIso,
            url: `${server.origin}/v2/Services/${serviceSid}/Verifications/${record.sid}`,
          },
          201,
        );
      }

      const verificationSid = form.get("VerificationSid")?.trim() || undefined;
      const to = form.get("To")?.trim() || undefined;
      const code = form.get("Code")?.trim() ?? "";

      if (!code || (!verificationSid && !to)) {
        return jsonResponse({ code: 60200, message: "Invalid parameter: Code and VerificationSid or To required", status: 400 }, 400);
      }

      let record: TwilioVerificationRecord | undefined;
      if (verificationSid) {
        record = st.bySid.get(verificationSid);
      } else if (to) {
        for (let i = st.records.length - 1; i >= 0; i--) {
          if (st.records[i]!.to === to && st.records[i]!.status === "pending") {
            record = st.records[i]!;
            break;
          }
        }
      }

      if (record && record.status === "pending" && clock.now() > record.expiresAtMs) {
        record.status = "expired";
      }

      if (!record || record.status !== "pending") {
        return jsonResponse(
          {
            code: 20404,
            message: "The requested resource /VerificationCheck was not found",
            status: 404,
          },
          404,
        );
      }

      if (record.attempts >= record.maxAttempts) {
        return jsonResponse(
          {
            code: 60202,
            message: "Max check attempts reached",
            more_info: "https://www.twilio.com/docs/errors/60202",
            status: 429,
          },
          429,
        );
      }

      record.attempts++;
      const matched = record.code === code;
      if (matched) {
        record.status = "approved";
      }

      return jsonResponse(
        {
          sid: record.sid,
          service_sid: serviceSid,
          account_sid: accountSid,
          to: record.to,
          channel: record.channel,
          status: record.status,
          valid: matched,
          amount: null,
          payee: null,
          sna_attempts_error_codes: [],
          date_created: new Date(record.createdAtMs).toISOString(),
          date_updated: new Date(clock.now()).toISOString(),
        },
        200,
      );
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
