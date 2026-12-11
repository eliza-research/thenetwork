import { jsonResponse, parseFormBody, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { MockSessionState, TwilioVerificationRecord, TwilioVerifyState } from "../state.ts";
import { onCitizenOutboundTouch } from "./citizens.ts";

export type { TwilioVerificationRecord, TwilioVerifyState };

const TWILIO_RATE_LIMIT = { limit: 100, windowMs: 60_000 };
const VERIFY_OTP_TTL_MS = 10 * 60_000;
const VERIFY_DEFAULT_MAX_ATTEMPTS = 5;
const TWILIO_OPT_OUT_KEYWORDS = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"]);
const TWILIO_OPT_IN_KEYWORDS = new Set(["START", "UNSTOP", "YES"]);

export function classifyTwilioKeyword(body: string): "opt_out" | "opt_in" | null {
  const keyword = body.trim().toUpperCase();
  if (TWILIO_OPT_OUT_KEYWORDS.has(keyword)) return "opt_out";
  if (TWILIO_OPT_IN_KEYWORDS.has(keyword)) return "opt_in";
  return null;
}

function parseBasicAuth(header: string | null): { accountSid: string; authToken: string } | null {
  if (!header) return null;
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header.trim());
  if (!match?.[1]) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(match[1], "base64").toString("utf8");
  } catch {
    return null;
  }
  const sep = decoded.indexOf(":");
  if (sep <= 0) return null;
  const accountSid = decoded.slice(0, sep);
  const authToken = decoded.slice(sep + 1);
  if (!accountSid || !authToken) return null;
  return { accountSid, authToken };
}

export function resolveVerifyOtpTtlMs(
  state: MockSessionState,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const configured = state.twilioVerify.verifyTtlMs;
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    return Math.round(configured);
  }
  const raw = env.MOCK_TWILIO_VERIFY_TTL_MS?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.round(parsed);
    }
  }
  return VERIFY_OTP_TTL_MS;
}

export function configureTwilioVerify(
  state: MockSessionState,
  opts: {
    accountSid?: string;
    authToken?: string;
    serviceSid?: string;
    rejectCustomFriendlyName?: boolean;
    verifyTtlMs?: number;
  },
): void {
  if ("accountSid" in opts) state.twilioVerify.accountSid = opts.accountSid;
  if ("authToken" in opts) state.twilioVerify.authToken = opts.authToken;
  if ("serviceSid" in opts) state.twilioVerify.serviceSid = opts.serviceSid;
  if (opts.rejectCustomFriendlyName !== undefined) {
    state.twilioVerify.rejectCustomFriendlyName = opts.rejectCustomFriendlyName;
  }
  if ("verifyTtlMs" in opts) state.twilioVerify.verifyTtlMs = opts.verifyTtlMs;
}

export function listTwilioVerifications(state: MockSessionState): readonly TwilioVerificationRecord[] {
  return [...state.twilioVerify.records];
}

export function getLastTwilioOtp(state: MockSessionState, phone?: string): TwilioVerificationRecord | undefined {
  const { records } = state.twilioVerify;
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i]!;
    if (!phone || rec.to === phone) return rec;
  }
  return undefined;
}

function deterministicOtpCode(seed: number, seq: number): string {
  const raw = Math.abs((seed * 7919 + seq * 13729) % 900_000);
  return String(100_000 + raw).padStart(6, "0");
}

function classifyPhoneLine(phone: string): { lineType: string; carrierName: string; riskScore: number; numberBlocked: boolean } {
  const digits = phone.replace(/\D/g, "");
  if (digits.endsWith("0000") || digits.includes("55509")) {
    return { lineType: "nonFixedVoip", carrierName: "TextNow / VoIP", riskScore: 92, numberBlocked: true };
  }
  if (digits.endsWith("9999")) {
    return { lineType: "mobile", carrierName: "AT&T Mobility", riskScore: 45, numberBlocked: true };
  }
  if (digits.endsWith("0001") || digits.includes("55508")) {
    return { lineType: "mobile", carrierName: "Mint Mobile MVNO", riskScore: 38, numberBlocked: false };
  }
  if (digits.endsWith("0002")) {
    return { lineType: "landline", carrierName: "Verizon Wireline", riskScore: 15, numberBlocked: false };
  }
  return { lineType: "mobile", carrierName: "AT&T Mobility", riskScore: 8, numberBlocked: false };
}

function parseGatherTwiml(twiml: string): { action?: string; numDigits?: number } {
  if (!twiml) return {};
  const gatherMatch = /<Gather\b([^>]*)>/i.exec(twiml);
  if (!gatherMatch) return {};
  const attrs = gatherMatch[1] ?? "";
  const actionMatch = /\baction=["']([^"']+)["']/i.exec(attrs);
  const digitsMatch = /\bnumDigits=["'](\d+)["']/i.exec(attrs);
  return {
    ...(actionMatch?.[1] ? { action: actionMatch[1].replace(/&amp;/g, "&") } : {}),
    ...(digitsMatch?.[1] ? { numDigits: Number(digitsMatch[1]) } : {}),
  };
}

export async function triggerTwilioDtmf(
  ctx: ServiceContext,
  input: {
    callSid?: string;
    digits: string;
    callbackUrl?: string;
    authToken?: string;
  },
): Promise<{ callSid: string; digits: string; callbackUrl?: string; deliveries: number }> {
  const call = input.callSid
    ? ctx.state.twilioCalls.find((c) => c.sid === input.callSid)
    : ctx.state.twilioCalls[ctx.state.twilioCalls.length - 1];

  const callSid = (typeof call?.sid === "string" ? call.sid : input.callSid) || ctx.registry.nextId(ctx.state, "CA");
  const accountSid = typeof call?.account_sid === "string" ? call.account_sid : "ACmock";
  const from = typeof call?.from === "string" ? call.from : "+14155550100";
  const to = typeof call?.to === "string" ? call.to : "+12125550199";
  const callbackUrl = input.callbackUrl || (typeof call?.gather_action === "string" ? call.gather_action : undefined);

  if (call) {
    call.dtmf_digits = input.digits;
    call.status = "completed";
  }

  const params: Record<string, string> = {
    CallSid: callSid,
    AccountSid: accountSid,
    From: from,
    To: to,
    Digits: input.digits,
    CallStatus: "in-progress",
  };

  const deliveries = await ctx.webhooks.dispatchForm(
    ctx.state,
    "twilio",
    "voice.dtmf",
    params,
    callbackUrl,
    input.authToken,
  );

  return {
    callSid,
    digits: input.digits,
    ...(callbackUrl ? { callbackUrl } : {}),
    deliveries: deliveries.length,
  };
}

export async function triggerTwilioInboundSms(
  ctx: ServiceContext,
  input: {
    from: string;
    to?: string;
    body: string;
    accountSid?: string;
    callbackUrl?: string;
    authToken?: string;
  },
): Promise<{ messageSid: string; optOut: boolean; deliveries: number }> {
  const nowMs = ctx.registry.clock.now();
  const sid = ctx.registry.nextId(ctx.state, "SM");
  const to = input.to ?? "+14155550100";
  const accountSid = input.accountSid ?? "ACmock";
  const keyword = classifyTwilioKeyword(input.body);
  const optOut = keyword === "opt_out";
  const optIn = keyword === "opt_in";
  if (optOut) {
    ctx.state.twilioOptedOut.add(input.from);
  } else if (optIn) {
    ctx.state.twilioOptedOut.delete(input.from);
  }

  ctx.state.twilioMessages.push({
    sid,
    account_sid: accountSid,
    to,
    from: input.from,
    body: input.body,
    direction: "inbound",
    status: "received",
    opt_out: optOut,
    date_created: new Date(nowMs).toUTCString(),
  });

  const params: Record<string, string> = {
    MessageSid: sid,
    AccountSid: accountSid,
    From: input.from,
    To: to,
    Body: input.body,
    NumMedia: "0",
    ...(optOut ? { OptOutType: "STOP" } : {}),
  };

  const deliveries = await ctx.webhooks.dispatchForm(
    ctx.state,
    "twilio",
    "sms.received",
    params,
    input.callbackUrl,
    input.authToken,
  );

  return { messageSid: sid, optOut, deliveries: deliveries.length };
}

export async function handleTwilioRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/twilio/")) return null;

  const nowMs = ctx.registry.clock.now();
  const rl = ctx.chaos.checkRateLimit(ctx.state.sessionId, "twilio", req.method, path, nowMs, TWILIO_RATE_LIMIT);
  const headers: Record<string, string> = {
    "x-rate-limit-limit": String(rl.result.limit),
    "x-rate-limit-remaining": String(rl.result.remaining),
    "x-rate-limit-reset": String(rl.result.resetAtSec),
    ...(rl.result.retryAfterSec > 0 ? { "retry-after": String(rl.result.retryAfterSec) } : {}),
  };
  const rateMeta = { limit: rl.result.limit, remaining: rl.result.remaining, resetAtSec: rl.result.resetAtSec };

  if (!rl.result.allowed) {
    return {
      service: "twilio",
      response: jsonResponse({ code: 20429, message: "Too Many Requests" }, 429, headers),
      rateLimit: rateMeta,
      chaosApplied: rl.chaosRuleId,
    };
  }

  // ── Twilio Verify v2 (Verifications & VerificationCheck) ────────────────
  const verifyMatch = /^\/twilio\/verify\/v2\/Services\/([^/]+)\/(Verifications|VerificationCheck)$/.exec(path);
  if (req.method === "POST" && verifyMatch) {
    const serviceSid = decodeURIComponent(verifyMatch[1]!);
    const endpoint = verifyMatch[2]!;
    const vs = ctx.state.twilioVerify;
    const auth = parseBasicAuth(req.headers.get("authorization"));
    const authOk =
      auth !== null &&
      (vs.accountSid === undefined || auth.accountSid === vs.accountSid) &&
      (vs.authToken === undefined || auth.authToken === vs.authToken);
    if (!authOk) {
      return {
        service: "twilio",
        response: jsonResponse(
          {
            code: 20003,
            message: "Authenticate",
            more_info: "https://www.twilio.com/docs/errors/20003",
            status: 401,
          },
          401,
          { ...headers, "www-authenticate": 'Basic realm="Twilio API"' },
        ),
        rateLimit: rateMeta,
      };
    }

    if (!/^VA[A-Za-z0-9_-]+$/.test(serviceSid) || (vs.serviceSid !== undefined && serviceSid !== vs.serviceSid)) {
      return {
        service: "twilio",
        response: jsonResponse({ code: 20404, message: "Service not found", status: 404 }, 404, headers),
        rateLimit: rateMeta,
      };
    }

    const ct = (req.headers.get("content-type") ?? "").toLowerCase();
    if (!ct.includes("application/x-www-form-urlencoded")) {
      return {
        service: "twilio",
        response: jsonResponse(
          { code: 20001, message: "Expected application/x-www-form-urlencoded body", status: 400 },
          400,
          headers,
        ),
        rateLimit: rateMeta,
      };
    }

    const form = await parseFormBody(req);
    const accountSid = auth.accountSid;

    if (endpoint === "Verifications") {
      const to = (form.To ?? "").trim();
      const channel = (form.Channel ?? "").trim();
      const customFriendlyName = (form.CustomFriendlyName ?? "").trim() || undefined;
      if (!to || !channel) {
        return {
          service: "twilio",
          response: jsonResponse({ code: 60200, message: "Invalid parameter: To and Channel are required", status: 400 }, 400, headers),
          rateLimit: rateMeta,
        };
      }
      if (customFriendlyName && vs.rejectCustomFriendlyName) {
        return {
          service: "twilio",
          response: jsonResponse(
            {
              code: 60204,
              message: "Custom friendly name is not supported for this Verify Service",
              more_info: "https://www.twilio.com/docs/errors/60204",
              status: 403,
            },
            403,
            headers,
          ),
          rateLimit: rateMeta,
        };
      }
      ctx.state.seq += 1;
      const sid = `VE${String(ctx.state.seq).padStart(32, "0")}`;
      const code = deterministicOtpCode(ctx.state.seed, ctx.state.seq);
      const record: TwilioVerificationRecord = {
        sid,
        serviceSid,
        accountSid,
        to,
        channel,
        ...(customFriendlyName ? { customFriendlyName } : {}),
        code,
        status: "pending",
        attempts: 0,
        maxAttempts: VERIFY_DEFAULT_MAX_ATTEMPTS,
        createdAtMs: nowMs,
        expiresAtMs: nowMs + resolveVerifyOtpTtlMs(ctx.state),
        updatedAtMs: nowMs,
      };
      vs.records.push(record);
      vs.bySid.set(sid, record);

      // Mirror into state.twilioMessages so GET /_mock/state/twilio exposes the issued OTP.
      ctx.state.twilioMessages.push({
        sid: record.sid,
        service_sid: serviceSid,
        account_sid: accountSid,
        to: record.to,
        from: "TwilioVerify",
        channel: record.channel,
        kind: "verify_otp",
        otp_code: record.code,
        body: `Your verification code is: ${record.code}`,
        direction: "outbound-api",
        status: record.status,
        attempts: record.attempts,
        max_attempts: record.maxAttempts,
        expires_at_ms: record.expiresAtMs,
        date_created: new Date(nowMs).toUTCString(),
      });

      return {
        service: "twilio",
        response: jsonResponse(
          {
            sid: record.sid,
            service_sid: record.serviceSid,
            account_sid: record.accountSid,
            to: record.to,
            channel: record.channel,
            status: record.status,
            valid: false,
            amount: null,
            payee: null,
            sna_attempts_error_codes: [],
            send_code_attempts: [
              {
                attempt_sid: `VL${record.sid.slice(2)}`,
                channel: record.channel,
                time: new Date(record.createdAtMs).toISOString(),
              },
            ],
            lookup: { carrier: null },
            date_created: new Date(record.createdAtMs).toISOString(),
            date_updated: new Date(record.updatedAtMs).toISOString(),
            url: `https://verify.twilio.com/v2/Services/${encodeURIComponent(record.serviceSid)}/Verifications/${encodeURIComponent(record.sid)}`,
          },
          201,
          headers,
        ),
        requestSummary: { serviceSid, to, channel },
        responseSummary: { sid: record.sid, status: record.status },
        rateLimit: rateMeta,
      };
    }

    // VerificationCheck
    const verificationSid = (form.VerificationSid ?? "").trim() || undefined;
    const to = (form.To ?? "").trim() || undefined;
    const code = (form.Code ?? "").trim();
    if (!code || (!verificationSid && !to)) {
      return {
        service: "twilio",
        response: jsonResponse({ code: 60200, message: "Invalid parameter: Code and VerificationSid or To required", status: 400 }, 400, headers),
        rateLimit: rateMeta,
      };
    }

    let record: TwilioVerificationRecord | undefined;
    if (verificationSid) {
      const candidate = vs.bySid.get(verificationSid);
      if (candidate && candidate.serviceSid === serviceSid) {
        record = candidate;
      }
    } else if (to) {
      for (let i = vs.records.length - 1; i >= 0; i--) {
        const c = vs.records[i]!;
        if (c.serviceSid === serviceSid && c.to === to && c.status === "pending") {
          record = c;
          break;
        }
      }
    }

    if (record && record.status === "pending" && nowMs > record.expiresAtMs) {
      record.status = "expired";
      record.updatedAtMs = nowMs;
      const mirrored = ctx.state.twilioMessages.find((m) => m.sid === record!.sid);
      if (mirrored) mirrored.status = "expired";
    }

    if (!record || record.status !== "pending") {
      return {
        service: "twilio",
        response: jsonResponse(
          {
            code: 20404,
            message: "The requested resource /VerificationCheck was not found",
            status: 404,
          },
          404,
          headers,
        ),
        rateLimit: rateMeta,
      };
    }

    if (record.attempts >= record.maxAttempts) {
      return {
        service: "twilio",
        response: jsonResponse(
          {
            code: 60202,
            message: "Max check attempts reached",
            more_info: "https://www.twilio.com/docs/errors/60202",
            status: 429,
          },
          429,
          headers,
        ),
        rateLimit: rateMeta,
      };
    }

    record.attempts += 1;
    record.updatedAtMs = nowMs;
    const matched = record.code === code;
    if (matched) {
      record.status = "approved";
    }
    const mirrored = ctx.state.twilioMessages.find((m) => m.sid === record!.sid);
    if (mirrored) {
      mirrored.status = record.status;
      mirrored.attempts = record.attempts;
    }

    return {
      service: "twilio",
      response: jsonResponse(
        {
          sid: record.sid,
          service_sid: record.serviceSid,
          account_sid: record.accountSid,
          to: record.to,
          channel: record.channel,
          status: record.status,
          valid: matched,
          amount: null,
          payee: null,
          sna_attempts_error_codes: [],
          date_created: new Date(record.createdAtMs).toISOString(),
          date_updated: new Date(record.updatedAtMs).toISOString(),
        },
        200,
        headers,
      ),
      requestSummary: { serviceSid, verificationSid: record.sid, to: record.to },
      responseSummary: { sid: record.sid, status: record.status, valid: matched, attempts: record.attempts },
      rateLimit: rateMeta,
    };
  }

  const lookupMatch = /^\/twilio\/lookups\/v2\/PhoneNumbers\/([^/]+)$/.exec(path);
  if (req.method === "GET" && lookupMatch) {
    const authHeader = req.headers.get("authorization");
    if (authHeader !== null) {
      const parsedAuth = parseBasicAuth(authHeader);
      const vs = ctx.state.twilioVerify;
      const authOk =
        parsedAuth !== null &&
        (vs.accountSid === undefined || parsedAuth.accountSid === vs.accountSid) &&
        (vs.authToken === undefined || parsedAuth.authToken === vs.authToken);
      if (!authOk) {
        return {
          service: "twilio",
          response: jsonResponse(
            {
              code: 20003,
              message: "Authenticate",
              more_info: "https://www.twilio.com/docs/errors/20003",
              status: 401,
            },
            401,
            { ...headers, "www-authenticate": 'Basic realm="Twilio API"' },
          ),
          rateLimit: rateMeta,
        };
      }
    }
    const phone = decodeURIComponent(lookupMatch[1]!);
    const worldPerson = ctx.state.livingWorld.getPopulation().resolveByAnyIdentifier(phone);
    const info = worldPerson
      ? {
          lineType: worldPerson.apollo.phoneLineType,
          carrierName: worldPerson.apollo.carrierName,
          riskScore: worldPerson.apollo.smsPumpingRiskScore,
          numberBlocked: worldPerson.apollo.smsPumpingRiskScore >= 90,
        }
      : classifyPhoneLine(phone);
    const fieldsParam = url.searchParams.get("Fields") ?? url.searchParams.get("fields");
    const requestedFields =
      fieldsParam !== null && fieldsParam.trim().length > 0
        ? new Set(
            fieldsParam
              .split(",")
              .map((f) => f.trim().toLowerCase())
              .filter(Boolean),
          )
        : null;
    const includeLineType = requestedFields === null || requestedFields.has("line_type_intelligence");
    const includePumpingRisk = requestedFields === null || requestedFields.has("sms_pumping_risk");
    const numberBlocked = info.numberBlocked || info.riskScore >= 90;
    const body = {
      calling_country_code: "1",
      country_code: "US",
      phone_number: phone,
      national_format: phone,
      valid: /^\+[1-9]\d{6,14}$/.test(phone),
      validation_errors: [],
      line_type_intelligence: includeLineType
        ? {
            type: info.lineType,
            carrier_name: info.carrierName,
            mobile_country_code: info.lineType === "landline" ? null : "310",
            mobile_network_code: info.lineType === "landline" ? null : "410",
            error_code: null,
          }
        : null,
      sms_pumping_risk: includePumpingRisk
        ? {
            carrier_risk_category: info.riskScore >= 70 ? "high" : info.riskScore >= 30 ? "moderate" : "low",
            sms_pumping_risk_score: info.riskScore,
            number_blocked: numberBlocked,
            number_blocked_date: numberBlocked ? new Date(nowMs - 86_400_000).toISOString() : null,
            number_blocked_last_3_months: numberBlocked,
            error_code: null,
          }
        : null,
      url: `https://lookups.twilio.com/v2/PhoneNumbers/${encodeURIComponent(phone)}`,
    };
    return {
      service: "twilio",
      response: jsonResponse(body, 200, headers),
      requestSummary: { phone, ...(fieldsParam ? { fields: fieldsParam } : {}) },
      responseSummary: { lineType: info.lineType, riskScore: info.riskScore, numberBlocked },
      rateLimit: rateMeta,
    };
  }

  const msgMatch = /^\/twilio\/2010-04-01\/Accounts\/([^/]+)\/Messages\.json$/.exec(path);
  if (req.method === "POST" && msgMatch) {
    const authHeader = req.headers.get("authorization");
    if (authHeader !== null) {
      const parsedAuth = parseBasicAuth(authHeader);
      const vs = ctx.state.twilioVerify;
      const authOk =
        parsedAuth !== null &&
        (vs.accountSid === undefined || parsedAuth.accountSid === vs.accountSid) &&
        (vs.authToken === undefined || parsedAuth.authToken === vs.authToken);
      if (!authOk) {
        return {
          service: "twilio",
          response: jsonResponse(
            { code: 20003, message: "Authenticate", more_info: "https://www.twilio.com/docs/errors/20003", status: 401 },
            401,
            { ...headers, "www-authenticate": 'Basic realm="Twilio API"' },
          ),
          rateLimit: rateMeta,
        };
      }
    }
    const form = await parseFormBody(req);
    const to = form.To ?? "";
    const from = form.From ?? "";
    const bodyText = form.Body ?? "";
    if (!to || !from) {
      return { service: "twilio", response: jsonResponse({ code: 21211, message: "To and From are required" }, 400, headers), rateLimit: rateMeta };
    }
    if (ctx.state.twilioOptedOut.has(to)) {
      return {
        service: "twilio",
        response: jsonResponse(
          {
            code: 21610,
            message: "Attempt to send to unsubscribed recipient",
            more_info: "https://www.twilio.com/docs/errors/21610",
            status: 400,
          },
          400,
          headers,
        ),
        requestSummary: { to, from, optedOut: true },
        responseSummary: { code: 21610 },
        rateLimit: rateMeta,
      };
    }
    const sid = ctx.registry.nextId(ctx.state, "SM");
    const rec = {
      sid,
      account_sid: msgMatch[1],
      to,
      from,
      body: bodyText,
      direction: "outbound-api",
      status: "queued",
      ...(form.StatusCallback ? { status_callback: form.StatusCallback } : {}),
      date_created: new Date(nowMs).toUTCString(),
    };
    const responseSnapshot = { ...rec };
    ctx.state.twilioMessages.push(rec);
    const webhookIds: string[] = [];
    if (form.StatusCallback) {
      const deliveries = await ctx.webhooks.dispatchForm(
        ctx.state,
        "twilio",
        "sms.status",
        {
          MessageSid: sid,
          AccountSid: msgMatch[1] ?? "ACmock",
          MessageStatus: "delivered",
          SmsStatus: "delivered",
          To: to,
          From: from,
        },
        form.StatusCallback,
      );
      if (deliveries.length > 0) {
        rec.status = "delivered";
      }
      for (const d of deliveries) webhookIds.push(d.deliveryId);
    }
    if (ctx.state.livingWorld.isEnabled()) {
      ctx.state.livingWorld.onTwilioSmsSent({
        messageSid: sid,
        to,
        from,
        body: bodyText,
        nowMs,
      });
    }
    onCitizenOutboundTouch(ctx, {
      surface: "twilio_sms",
      lookup: { phone: to },
      text: bodyText,
    });
    return {
      service: "twilio",
      response: jsonResponse(responseSnapshot, 201, headers),
      requestSummary: { to, from, bodyLen: bodyText.length },
      responseSummary: { sid, status: responseSnapshot.status },
      rateLimit: rateMeta,
      ...(webhookIds.length ? { webhookTriggered: webhookIds } : {}),
    };
  }

  const msgGetMatch = /^\/twilio\/2010-04-01\/Accounts\/([^/]+)\/Messages\/([^/]+)\.json$/.exec(path);
  if (req.method === "GET" && msgGetMatch) {
    const sid = decodeURIComponent(msgGetMatch[2]!);
    const found = ctx.state.twilioMessages.find((m) => m.sid === sid);
    if (!found) {
      return { service: "twilio", response: jsonResponse({ code: 20404, message: `Message ${sid} not found` }, 404, headers), rateLimit: rateMeta };
    }
    return { service: "twilio", response: jsonResponse(found, 200, headers), rateLimit: rateMeta };
  }

  const callMatch = /^\/twilio\/2010-04-01\/Accounts\/([^/]+)\/Calls\.json$/.exec(path);
  if (req.method === "POST" && callMatch) {
    const form = await parseFormBody(req);
    const to = form.To ?? "";
    const from = form.From ?? "";
    if (!to || !from) {
      return { service: "twilio", response: jsonResponse({ code: 21211, message: "To and From are required" }, 400, headers), rateLimit: rateMeta };
    }
    const sid = ctx.registry.nextId(ctx.state, "CA");
    const twiml = form.Twiml ?? "";
    const gather = parseGatherTwiml(twiml);
    const rec = {
      sid,
      account_sid: callMatch[1],
      to,
      from,
      status: "queued",
      ...(twiml ? { twiml } : {}),
      ...(form.Url ? { url: form.Url } : {}),
      ...(form.StatusCallback ? { status_callback: form.StatusCallback } : {}),
      ...(gather.action ? { gather_action: gather.action } : {}),
      ...(gather.numDigits !== undefined ? { gather_num_digits: gather.numDigits } : {}),
      dtmf_digits: null,
      date_created: new Date(nowMs).toUTCString(),
    };
    ctx.state.twilioCalls.push(rec);
    if (ctx.state.livingWorld.isEnabled()) {
      ctx.state.livingWorld.onTwilioVoiceCall({
        callSid: sid,
        to,
        from,
        dealId: form.DealId || undefined,
        expectedPin: form.ExpectedPin || undefined,
        callbackUrl: gather.action || form.StatusCallback || undefined,
        nowMs,
      });
    }
    const webhookIds: string[] = [];
    if (form.StatusCallback) {
      const deliveries = await ctx.webhooks.dispatchForm(
        ctx.state,
        "twilio",
        "voice.status",
        {
          CallSid: sid,
          AccountSid: callMatch[1] ?? "ACmock",
          CallStatus: "ringing",
          To: to,
          From: from,
        },
        form.StatusCallback,
      );
      for (const d of deliveries) webhookIds.push(d.deliveryId);
    }
    onCitizenOutboundTouch(ctx, {
      surface: "twilio_call",
      lookup: { phone: to },
      callSid: sid,
      text: twiml,
    });
    return {
      service: "twilio",
      response: jsonResponse(rec, 201, headers),
      requestSummary: { to, from, hasGather: Boolean(gather.action) },
      responseSummary: { sid, status: "queued", gatherAction: gather.action ?? null },
      rateLimit: rateMeta,
      ...(webhookIds.length ? { webhookTriggered: webhookIds } : {}),
    };
  }

  const callGetMatch = /^\/twilio\/2010-04-01\/Accounts\/([^/]+)\/Calls\/([^/]+)\.json$/.exec(path);
  if (req.method === "GET" && callGetMatch) {
    const sid = decodeURIComponent(callGetMatch[2]!);
    const found = ctx.state.twilioCalls.find((c) => c.sid === sid);
    if (!found) {
      return { service: "twilio", response: jsonResponse({ code: 20404, message: `Call ${sid} not found` }, 404, headers), rateLimit: rateMeta };
    }
    return { service: "twilio", response: jsonResponse(found, 200, headers), rateLimit: rateMeta };
  }

  return {
    service: "twilio",
    response: jsonResponse({ code: 20404, message: `Unhandled Twilio route ${req.method} ${path}` }, 404, headers),
    rateLimit: rateMeta,
  };
}
