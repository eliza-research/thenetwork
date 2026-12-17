import type { TwilioVerificationRecord, TwilioVerifyState } from "../state.ts";

export const SIM_TWILIO_VERIFY = {
  accountSid: "ACSIM0000000000000000000000000001",
  authToken: "sim-twilio-auth-token",
  serviceSid: "VASIM0000000000000000000000000001",
} as const;

interface VerifyRequest {
  state: TwilioVerifyState;
  accountSid: string;
  serviceSid: string;
  endpoint: string;
  form: URLSearchParams;
  nowMs: number;
  ttlMs: number;
  maxAttempts: number;
  baseUrl: string;
  nextSequence(): number;
  nextCode(sequence: number): string;
}

function pending(request: VerifyRequest, to: string, sid?: string) {
  const { state, accountSid, serviceSid, nowMs } = request;
  let record = sid ? state.bySid.get(sid) : undefined;
  if (!sid) {
    for (let i = state.records.length - 1; i >= 0; i--) {
      const item = state.records[i]!;
      if (item.to === to && item.serviceSid === serviceSid && item.accountSid === accountSid) {
        record = item;
        break;
      }
    }
  }
  if (!record || record.accountSid !== accountSid || record.serviceSid !== serviceSid || record.status !== "pending") {
    return;
  }
  if (nowMs >= record.expiresAtMs) {
    record.status = "expired";
    record.updatedAtMs = nowMs;
    return;
  }
  return record;
}

function payload(record: TwilioVerificationRecord) {
  return {
    sid: record.sid,
    service_sid: record.serviceSid,
    account_sid: record.accountSid,
    to: record.to,
    channel: record.channel,
    status: record.status,
    valid: record.status === "approved",
    amount: null,
    payee: null,
    sna_attempts_error_codes: [],
    date_created: new Date(record.createdAtMs).toISOString(),
    date_updated: new Date(record.updatedAtMs).toISOString(),
  };
}

function failure(status: number, code: number, message: string) {
  return { status, body: { code, status, message, more_info: `https://www.twilio.com/docs/errors/${code}` } };
}

export function twilioPreflight(
  { accountSid, authToken, serviceSid }: Pick<TwilioVerifyState, "accountSid" | "authToken" | "serviceSid">,
  authorization: string | null,
  target: { account: string } | { service: string },
) {
  if (!accountSid || !/^AC[A-Za-z0-9_-]+$/.test(accountSid) || !authToken) return failure(401, 20003, "Authenticate");
  // The Basic scheme name is case-insensitive (RFC 7617) and the separator
  // is whitespace, as the sibling parseBasicAuth in twilio.ts already reads
  // it: "basic <creds>" is the same credential, not a failed login. The
  // decoded credential itself must still match exactly.
  const basic = authorization ? /^Basic\s+([A-Za-z0-9+/]+={0,2})$/i.exec(authorization.trim()) : null;
  if (!basic || Buffer.from(basic[1]!, "base64").toString("utf8") !== `${accountSid}:${authToken}`) {
    return failure(401, 20003, "Authenticate");
  }
  if ("account" in target) {
    if (target.account !== accountSid) return failure(404, 20404, "Account not found");
    return { status: 200, body: { sid: accountSid, status: "active" } };
  }
  if (!serviceSid || !/^VA[A-Za-z0-9_-]+$/.test(serviceSid) || target.service !== serviceSid) {
    return failure(404, 20404, "Service not found");
  }
  return { status: 200, body: { sid: serviceSid, account_sid: accountSid } };
}

export function twilioVerify(request: VerifyRequest) {
  const { state, accountSid, serviceSid, nowMs, form } = request;
  const to = form.get("To")?.trim() ?? "";
  if (request.endpoint === "Verifications") {
    const channel = form.get("Channel")?.trim();
    if (!to || !channel) return failure(400, 60200, "Invalid parameter: To and Channel are required");
    const customFriendlyName = form.get("CustomFriendlyName")?.trim();
    if (customFriendlyName && state.rejectCustomFriendlyName) {
      return failure(403, 60204, "Custom friendly name is not supported for this Verify Service");
    }

    const sequence = request.nextSequence();
    const suffix = String(sequence).padStart(32, "0");
    let record = pending(request, to);
    if (!record || record.attempts >= record.maxAttempts) {
      if (record) record.status = "canceled";
      record = {
        sid: `VE${suffix}`,
        accountSid,
        serviceSid,
        to,
        channel,
        ...(customFriendlyName ? { customFriendlyName } : {}),
        code: request.nextCode(sequence),
        status: "pending",
        attempts: 0,
        maxAttempts: request.maxAttempts,
        createdAtMs: nowMs,
        expiresAtMs: nowMs + request.ttlMs,
        updatedAtMs: nowMs,
        sends: [],
      };
      state.records.push(record);
      state.bySid.set(record.sid, record);
    }
    record.updatedAtMs = nowMs;
    record.channel = channel;
    record.sends.push({ attempt_sid: `VL${suffix}`, channel, time: new Date(nowMs).toISOString() });
    return {
      status: 201,
      record,
      body: {
        ...payload(record),
        send_code_attempts: record.sends,
        lookup: {},
        url: `${request.baseUrl}/v2/Services/${encodeURIComponent(serviceSid)}/Verifications/${record.sid}`,
      },
    };
  }

  const sid = form.get("VerificationSid")?.trim();
  const code = form.get("Code")?.trim();
  if (!code || (!sid && !to)) return failure(400, 60200, "Invalid parameter: Code and VerificationSid or To required");
  const record = pending(request, to, sid);
  if (!record) return failure(404, 20404, "The requested resource /VerificationCheck was not found");
  record.updatedAtMs = nowMs;
  if (record.attempts >= record.maxAttempts) {
    record.status = "canceled";
    return failure(429, 60202, "Max check attempts reached");
  }
  record.attempts++;
  if (record.code === code) record.status = "approved";
  return { status: 200, record, body: payload(record) };
}
