// Web phone verification (platform plan 3.1-3.2). The provider sends the code; this service keeps
// the challenge, the attempt count, the expiry and the rate limits, the same for every provider.
//  - 3 sends per number per hour and 6 a day (across every app), 10 per IP per hour, at least 30 s
//    between sends to a number, and a global budget of sends per hour (an alert in the log when it is
//    reached). A refused request is not counted, so it never extends a limit.
//  - A code expires after 10 minutes. 5 wrong codes use the challenge up. Code checks are limited too:
//    10 per number and 30 per IP per hour, across every app.
//  - Every limit is the same whether or not the number is known (no enumeration).
import { publicAppId } from "../../core/src/types.ts";
import { randomInt, randomUUID } from "node:crypto";
import { BlooioClient, ChannelSendError, resolveSenderLine, type BlooioClientOptions } from "@thenetwork/blooio";
import { DAY, HOUR } from "../../core/src/clock.ts";
import { devLoopbackUrl, resolveDevLoopbackUrl } from "../../core/src/dev-loopback.ts";
import {
  initial, otpBucketAllows, otpChallengeMaxAttempts, otpChecksPerIpHour, otpChecksPerPhoneHour, otpGapLeft, otpLifetimeMs, otpPhoneHourAllows, otpSendDecision, otpSendGapMs, otpStartCounts,
  otpSendsGlobalHour, otpSendsPerIpHour, otpSendsPerPhoneDay, otpSendsPerPhoneHour, step,
} from "@thenetwork/core/rules/otpLimits";
import type { AppId, AppInfo } from "./apps.ts";
import { readCappedText } from "@thenetwork/core/body";
import { devShortcutsAllowed, type Env } from "./env.ts";
import { otpConfigProblems, otpCredential } from "./otp-config.ts";
import { isSyntheticPhone, keyedHash, maskPhone, safeEqual } from "./phone.ts";
import type { PeopleStore } from "./store.ts";

export interface OtpProvider {
  readonly name: string;
  /** Send a code to the number. Return the code only when this server must check its hash, and the private provider locators for the verification. */
  send(e164: string, app: AppInfo): Promise<{ code?: string; ref?: string; chatId?: string }>;
  /** Check a code that the provider holds (Twilio Verify), bound to the verification `ref` when there is one. Not used when send returned the code. */
  check?(e164: string, code: string, ref?: string | null): Promise<boolean>;
}

export const sixDigits = () => String(randomInt(0, 1_000_000)).padStart(6, "0");

/**
 * Dev only: fixed 6-digit OTP code for synthetic 555-01xx numbers. Refused outside PLATFORM_ENV=dev,
 * on invalid format, or when combined with a real OTP_PROVIDER.
 */
export function devOtpCodeFromEnv(env: Env = process.env): string | undefined {
  const raw = env.PLATFORM_DEV_OTP_CODE;
  if (!raw) return undefined;
  if (!devShortcutsAllowed(env)) throw new Error("PLATFORM_DEV_OTP_CODE is refused in production and outside PLATFORM_ENV=dev");
  if (!/^\d{6}$/.test(raw)) throw new Error("PLATFORM_DEV_OTP_CODE must be a 6-digit code");
  return raw;
}

/**
 * Dev only: makes a code and prints it to the server log. Refused in production and in any
 * environment not declared dev (PLATFORM_ENV=dev; env.ts). Nothing is sent.
 */
export class DevConsoleProvider implements OtpProvider {
  readonly name = "dev_console";
  private readonly fixedSyntheticCode: string | undefined;
  constructor(env: Env = process.env, private readonly log: (s: string) => void = s => console.log(s)) {
    if (!devShortcutsAllowed(env)) throw new Error("DevConsoleProvider is refused in production and outside PLATFORM_ENV=dev");
    this.fixedSyntheticCode = devOtpCodeFromEnv(env);
  }
  async send(e164: string, app: AppInfo) {
    if (this.fixedSyntheticCode !== undefined && isSyntheticPhone(e164)) {
      const code = this.fixedSyntheticCode;
      this.log(`[otp dev] ${app.id} ${maskPhone(e164)} code ${code}`);
      return { code };
    }
    const code = sixDigits();
    this.log(`[otp dev] ${app.id} ${maskPhone(e164)} code ${code}`);
    return { code };
  }
}

/**
 * Twilio Verify v2. Runs only with OTP_PROVIDER=twilio and TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and
 * TWILIO_VERIFY_SERVICE_SID set. Twilio holds and checks the code. Tests pass a fake fetch.
 */
export class TwilioVerifyProvider implements OtpProvider {
  readonly name = "twilio_verify";
  private readonly auth: string;
  private readonly service: string;
  private readonly useCustomFriendlyName: boolean;
  private readonly baseUrl: string;
  constructor(env: Env = process.env, private readonly fetchFn: typeof fetch = fetch, private readonly timeoutMs = 10_000) {
    if (env.OTP_PROVIDER !== "twilio") throw new Error("TwilioVerifyProvider needs OTP_PROVIDER=twilio");
    const sid = otpCredential(env.TWILIO_ACCOUNT_SID);
    const token = otpCredential(env.TWILIO_AUTH_TOKEN);
    const service = otpCredential(env.TWILIO_VERIFY_SERVICE_SID);
    if (!sid || !token || !service) throw new Error("TwilioVerifyProvider needs TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_VERIFY_SERVICE_SID");
    this.auth = `Basic ${btoa(`${sid}:${token}`)}`;
    this.service = service;
    this.useCustomFriendlyName = env.TWILIO_VERIFY_CUSTOM_FRIENDLY_NAME !== "0";
    this.baseUrl = resolveDevLoopbackUrl(env.TWILIO_VERIFY_BASE_URL, "https://verify.twilio.com", env);
  }
  private async post(path: string, form: Record<string, string>) {
    const res = await this.fetchFn(`${this.baseUrl}/v2/Services/${encodeURIComponent(this.service)}/${path}`, {
      method: "POST",
      redirect: "error",
      headers: { authorization: this.auth, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    // Only `status` and `sid` are read, so cap the body like the other
    // provider answers: an oversized body is treated exactly like a
    // malformed one instead of being buffered whole on the OTP auth path.
    // A read/network error lands in the same "too_large" bucket on purpose:
    // both mean the body is untrusted and must yield an empty result, never
    // partial data that could approve a check.
    const raw = await readCappedText(res, 16 * 1024).catch(() => "too_large" as const);
    let body: { status?: string; sid?: string } = {};
    if (raw !== "too_large") {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as { status?: string; sid?: string };
      } catch { body = {}; }
    }
    return { ok: res.ok, status: res.status, body };
  }
  async send(e164: string, app: AppInfo) {
    const form = { To: e164, Channel: "sms", ...(this.useCustomFriendlyName ? { CustomFriendlyName: app.name } : {}) };
    const r = await this.post("Verifications", form);
    if (!r.ok) throw new Error(`twilio verify send failed (${r.status})`);
    return r.body.sid ? { ref: r.body.sid } : {};
  }
  async check(e164: string, code: string, ref?: string | null) {
    const r = await this.post("VerificationCheck", ref ? { VerificationSid: ref, Code: code } : { To: e164, Code: code });
    return r.ok && r.body.status === "approved";
  }
}

export class BlooioOtpProvider implements OtpProvider {
  readonly name = "blooio";
  private readonly client: BlooioClient;
  private readonly from: string;
  constructor(env: Env = process.env, options: Pick<BlooioClientOptions, "fetch" | "baseUrl" | "timeoutMs"> = {}) {
    if (env.OTP_PROVIDER !== "blooio") throw new Error("BlooioOtpProvider needs OTP_PROVIDER=blooio");
    const problems = otpConfigProblems(env);
    if (problems.length) throw new Error(`BlooioOtpProvider needs ${problems.join(", ")}`);
    this.from = resolveSenderLine(env)!;
    const baseUrl = options.baseUrl ?? devLoopbackUrl(env.BLOOIO_API_BASE, env);
    this.client = new BlooioClient({ ...options, ...(baseUrl ? { baseUrl } : {}), env, apiKey: env.BLOOIO_API_KEY!, requireKnownSendStatus: true });
  }
  async send(e164: string, app: AppInfo) {
    const code = sixDigits();
    try {
      const receipt = await this.client.send({ from: this.from, to: e164, text: `${app.name} verification code: ${code}. Expires in 10 minutes. Do not share this code.`, idempotencyKey: `otp:${randomUUID()}` });
      if (receipt.status === "failed") throw new Error("rejected");
      return { code, ref: receipt.providerMessageId, chatId: receipt.chatId };
    } catch (error) {
      // Provider errors can echo the code, recipient or key. Retain only bounded metadata.
      const failure = error instanceof ChannelSendError && ["retryable", "await_recipient", "blocked", "invalid", "auth", "unknown"].includes(error.failure) ? error.failure : "unknown";
      const status = error instanceof ChannelSendError && typeof error.status === "number" && Number.isInteger(error.status) && error.status >= 100 && error.status <= 599 ? error.status : "none";
      throw new Error(`Blooio OTP send was not confirmed; no fallback was attempted (failure=${failure}, http=${status})`);
    }
  }
}

/** Explicit provider selection. No retry or fallback to another provider. The console is dev-only. */
export function otpProviderFromEnv(env: Env = process.env): OtpProvider {
  const fixedCode = devOtpCodeFromEnv(env);
  if (fixedCode && env.OTP_PROVIDER && env.OTP_PROVIDER !== "dev_console") {
    throw new Error("PLATFORM_DEV_OTP_CODE cannot be combined with a real OTP_PROVIDER");
  }
  if (env.OTP_PROVIDER === "twilio") return new TwilioVerifyProvider(env);
  if (env.OTP_PROVIDER === "blooio") return new BlooioOtpProvider(env);
  if (env.OTP_PROVIDER && env.OTP_PROVIDER !== "dev_console") throw new Error("Unknown OTP_PROVIDER");
  return new DevConsoleProvider(env);
}

export interface OtpLimits {
  ttlMs: number;
  maxAttempts: number;
  perPhonePerHour: number;
  perPhonePerDay: number;
  perIpPerHour: number;
  minGapMs: number;
  /** Every send, every number, every app: a ceiling against SMS pumping. */
  globalPerHour: number;
  /** Code checks (right or wrong) per number and per IP, across every app. */
  verifyPerPhonePerHour: number;
  verifyPerIpPerHour: number;
}
export const OTP_LIMITS: OtpLimits = {
  ttlMs: otpLifetimeMs,
  maxAttempts: otpChallengeMaxAttempts,
  perPhonePerHour: otpSendsPerPhoneHour,
  perPhonePerDay: otpSendsPerPhoneDay,
  perIpPerHour: otpSendsPerIpHour,
  minGapMs: otpSendGapMs,
  globalPerHour: otpSendsGlobalHour,
  verifyPerPhonePerHour: otpChecksPerPhoneHour,
  verifyPerIpPerHour: otpChecksPerIpHour,
};

function parseStrictIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    octets.push(n);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function parseIpv6Hextets(raw: string): number[] | null {
  let host = raw;
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  const zoneIdx = host.indexOf("%");
  if (zoneIdx >= 0) host = host.slice(0, zoneIdx);
  if (!host.includes(":")) return null;

  // RFC 4291 §2.2: embedded IPv4 tail occupies the final two 16-bit groups.
  const lastColon = host.lastIndexOf(":");
  const tail = host.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseStrictIpv4(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    host = `${host.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const parts = host.split("::");
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(":") : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  if (parts.length === 1 && left.length !== 8) return null;
  const fill = 8 - left.length - right.length;
  if (fill < 0 || (parts.length === 2 && fill === 0)) return null;
  const tokens = parts.length === 2 ? [...left, ...Array<string>(fill).fill("0"), ...right] : left;
  if (tokens.length !== 8) return null;
  const hextets: number[] = [];
  for (const tok of tokens) {
    if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
    hextets.push(Number.parseInt(tok, 16));
  }
  return hextets;
}

/**
 * The rate-limit bucket of a client address: an IPv4 address as it is, an IPv6 address by its /64
 * (any VPS has a whole /64, so a per-address bucket would be unlimited; audit: IPv6 buckets).
 * IPv4-mapped IPv6 addresses ("::ffff:0:0/96" in dotted or hex form) map to their IPv4 bucket.
 * Anything else (for example "unknown") is its own bucket.
 */
export function ipBucket(ip: string): string {
  const a = ip.trim().toLowerCase();
  const v4 = parseStrictIpv4(a);
  if (v4) return v4.join(".");
  const v6 = parseIpv6Hextets(a);
  if (!v6) return a;
  if (v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0xffff) {
    const hi = v6[6]!, lo = v6[7]!;
    return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
  }
  return `${v6.slice(0, 4).map(g => g.toString(16)).join(":")}::/64`;
}

export type OtpStart = { ok: true } | { ok: false; error: "rate_limited"; retryAfterMs: number };

/** A limit override must be a finite count; anything else keeps the audited default. */
function validOtpLimit(value: number | undefined, fallback: number, allowZero = false): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored > 0 || (allowZero && floored === 0) ? floored : fallback;
}

export class OtpService {
  readonly limits: OtpLimits;
  constructor(
    private readonly store: PeopleStore,
    private readonly provider: OtpProvider,
    private readonly opts: { hashKey: string; now?: () => number; limits?: Partial<OtpLimits>; log?: (s: string) => void },
  ) {
    // A spread override of Infinity/NaN/negative silently un-capped (or NaN-poisoned) a
    // send/verify bucket, the challenge TTL, or the attempt cap.
    const o = opts.limits ?? {};
    this.limits = {
      ttlMs: validOtpLimit(o.ttlMs, OTP_LIMITS.ttlMs),
      maxAttempts: validOtpLimit(o.maxAttempts, OTP_LIMITS.maxAttempts),
      perPhonePerHour: validOtpLimit(o.perPhonePerHour, OTP_LIMITS.perPhonePerHour),
      perPhonePerDay: validOtpLimit(o.perPhonePerDay, OTP_LIMITS.perPhonePerDay),
      perIpPerHour: validOtpLimit(o.perIpPerHour, OTP_LIMITS.perIpPerHour),
      minGapMs: validOtpLimit(o.minGapMs, OTP_LIMITS.minGapMs, true),
      globalPerHour: validOtpLimit(o.globalPerHour, OTP_LIMITS.globalPerHour),
      verifyPerPhonePerHour: validOtpLimit(o.verifyPerPhonePerHour, OTP_LIMITS.verifyPerPhonePerHour),
      verifyPerIpPerHour: validOtpLimit(o.verifyPerIpPerHour, OTP_LIMITS.verifyPerIpPerHour),
    };
  }
  private now() { return (this.opts.now ?? Date.now)(); }

  /** Rate-limit, then send. A provider error is logged and not shown (the response stays the same). */
  async start(app: AppInfo, e164: string, ip: string, banned: boolean): Promise<OtpStart> {
    const at = this.now(), L = this.limits;
    const hourLeft = HOUR - (at % HOUR);
    const limited = (retryAfterMs = hourLeft): OtpStart => ({ ok: false, error: "rate_limited", retryAfterMs });
    const phoneKey = keyedHash(this.opts.hashKey, e164);
    const buckets = [
      { key: `otp:ip:${keyedHash(this.opts.hashKey, ipBucket(ip))}`, windowMs: HOUR },
      { key: `otp:phone:${phoneKey}`, windowMs: HOUR },
      { key: `otp:phone_day:${phoneKey}`, windowMs: DAY },
      { key: "otp:global", windowMs: HOUR },
    ];
    const { flow, gapLeft } = await this.store.hitAll(buckets, at, ([address, phoneHour, phoneDay, global]) => {
      const gapLeft = otpGapLeft(phoneHour!.prevAt !== null, phoneHour!.prevAt ?? 0, at, L.minGapMs);
      const flow = otpSendDecision(
        otpBucketAllows(address!.used, L.perIpPerHour),
        otpPhoneHourAllows(phoneHour!.used, L.perPhonePerHour, gapLeft), gapLeft,
        otpBucketAllows(phoneDay!.used, L.perPhonePerDay),
        otpBucketAllows(global!.used, L.globalPerHour),
      );
      return { count: otpStartCounts(flow), value: { flow, gapLeft } };
    });
    let challenge = flow;
    if (challenge.phase !== "Sending") {
      if (challenge.reason === "LimitedGlobal") this.opts.log?.(`[otp] ALERT: the global budget of ${L.globalPerHour} codes an hour is used up; sends are refused until the hour ends`);
      return limited(challenge.reason === "LimitedGap" ? gapLeft : challenge.reason === "LimitedDay" ? DAY - (at % DAY) : hourLeft);
    }
    if (banned) return step(challenge, { type: "withholdSend" }).phase === "StartComplete" ? { ok: true } : limited();
    // spec/otpLimits.md, "Start keeps its public response private"
    try {
      const { code, ref, chatId } = await this.provider.send(e164, app);
      challenge = step(challenge, { type: "recordSend", providerAccepted: true });
      if (challenge.phase === "RecordingChallenge") await this.store.putChallenge({
          app: app.id, e164, provider: this.provider.name, providerRef: ref ?? null, providerChatId: chatId ?? null,
          codeHash: code ? keyedHash(this.opts.hashKey, `${publicAppId(app.id)}:${e164}:${code}`) : null,
          attempts: 0, createdAt: at, expiresAt: at + L.ttlMs, consumedAt: null,
        });
    } catch (e) {
      this.opts.log?.(`[otp] send failed for ${app.id}: ${(e as Error).message}`);
      if (challenge.phase === "Sending") challenge = step(challenge, { type: "recordSend", providerAccepted: false });
    }
    const done = step(challenge, { type: "finishStart" });
    return done.phase === "StartComplete" ? { ok: true } : limited();
  }

  /** True once for the right code on the newest live challenge. Wrong, expired, used-up and unknown all give false. */
  async verify(app: AppId, e164: string, code: string, ip = "unknown"): Promise<boolean> {
    // spec/otpLimits.md, "Verification needs a claimed attempt, the right code, and a successful consume"
    let challenge = step(initial, { type: "beginVerification", codeWellFormed: /^\d{4,10}$/.test(code) });
    if (challenge.phase !== "CheckAddress") return false;
    const at = this.now(), L = this.limits;
    const buckets = [
      { key: `otp:verify:ip:${keyedHash(this.opts.hashKey, ipBucket(ip))}`, windowMs: HOUR },
      { key: `otp:verify:phone:${keyedHash(this.opts.hashKey, e164)}`, windowMs: HOUR },
    ];
    challenge = await this.store.hitAll(buckets, at, ([address, phone]) => {
      let flow = step(challenge, { type: "readCheckAddress", allowed: otpBucketAllows(address!.used, L.verifyPerIpPerHour) });
      if (flow.phase === "CheckPhone") flow = step(flow, { type: "readCheckPhone", allowed: otpBucketAllows(phone!.used, L.verifyPerPhonePerHour) });
      return { count: flow.phase === "ReadingChallenge", value: flow };
    });
    if (challenge.phase !== "ReadingChallenge") return false;
    const c = await this.store.latestChallenge(app, e164);
    challenge = step(challenge, { type: "readChallenge", matchingProvider: c?.provider === this.provider.name });
    if (challenge.phase !== "ClaimingAttempt" || !c) return false;
    challenge = step(challenge, { type: "claimAttempt", claimed: await this.store.claimAttempt(c.id, L.maxAttempts, at) });
    if (challenge.phase !== "CheckingCode") return false;
    let ok: boolean;
    if (c.codeHash) ok = safeEqual(c.codeHash, keyedHash(this.opts.hashKey, `${publicAppId(app)}:${e164}:${code}`));
    else ok = this.provider.check ? await this.provider.check(e164, code, c.providerRef).catch(() => false) : false;
    challenge = step(challenge, { type: "checkCode", correct: ok });
    if (challenge.phase !== "ConsumingChallenge") return false;
    return step(challenge, { type: "consumeChallenge", consumed: await this.store.consumeChallenge(c.id, at) }).phase === "Verified";
  }
}
