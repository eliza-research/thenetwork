import { RealClock, type Clock } from "../clock.ts";

export const SVC_TS_HEADER = "x-ntwrk-svc-ts";
export const SVC_ID_HEADER = "x-ntwrk-svc-id";
export const SVC_SIG_HEADER = "x-ntwrk-svc-sig";
export const SVC_HEADERS = {
  ts: SVC_TS_HEADER,
  id: SVC_ID_HEADER,
  sig: SVC_SIG_HEADER,
} as const;
export const SVC_MAX_SKEW_S = 60;
export const SVC_MIN_SECRET = 32;

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

async function sha256Hex(body: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(body)));
}

async function hmacHex(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}

function hasValidSecret(secret: string | undefined): secret is string {
  return (
    typeof secret === "string" && enc.encode(secret).length >= SVC_MIN_SECRET
  );
}

function isValidRequestId(id: string | null | undefined): id is string {
  return typeof id === "string" && id.length > 0 && !/[\r\n]/.test(id);
}

const SVC_TS_RE = /^(?:0|[1-9]\d{0,11})$/;

function parseSvcTimestamp(raw: string | null | undefined): number | null {
  if (typeof raw !== "string" || !SVC_TS_RE.test(raw)) return null;
  return Number(raw);
}

export async function svcCanonical(
  method: string,
  path: string,
  ts: number,
  id: string,
  body: string,
): Promise<string> {
  return `${method.toUpperCase()}\n${path}\n${ts}\n${id}\n${await sha256Hex(body)}`;
}

function assertSecret(secret: string | undefined): asserts secret is string {
  if (!hasValidSecret(secret))
    throw new Error(
      `SERVICE_TURN_SECRET missing or shorter than ${SVC_MIN_SECRET} bytes`,
    );
}

function assertRequestId(id: string): void {
  if (!isValidRequestId(id))
    throw new Error(`${SVC_ID_HEADER} must be non-empty and single-line`);
}

const defaultClock: Clock = new RealClock();

export async function svcSign(
  secret: string | undefined,
  req: {
    method: string;
    path: string;
    id: string;
    body: string;
    nowS?: number;
    clock?: Clock;
  },
): Promise<Record<string, string>> {
  assertSecret(secret);
  assertRequestId(req.id);
  // The verifier reads whole unix seconds (SVC_TS_RE): floor here so a fractional
  // nowS or clock does not sign a timestamp spelling the verifier refuses as missing.
  const ts = Math.floor(req.nowS ?? (req.clock ?? defaultClock).now() / 1000);
  if (!Number.isFinite(ts)) throw new Error("svc timestamp must be a finite number");
  const sig = await hmacHex(
    secret,
    await svcCanonical(req.method, req.path, ts, req.id, req.body),
  );
  return {
    [SVC_TS_HEADER]: String(ts),
    [SVC_ID_HEADER]: req.id,
    [SVC_SIG_HEADER]: sig,
  };
}

export type SvcVerify =
  | { ok: true; id: string }
  | { ok: false; reason: "missing" | "stale" | "bad_signature" | "no_secret" };

export async function svcVerify(
  secret: string | undefined,
  req: {
    method: string;
    path: string;
    headers: { get(name: string): string | null };
    body: string;
    nowS?: number;
    clock?: Clock;
  },
): Promise<SvcVerify> {
  if (!hasValidSecret(secret)) return { ok: false, reason: "no_secret" };
  const ts = parseSvcTimestamp(req.headers.get(SVC_TS_HEADER));
  const id = req.headers.get(SVC_ID_HEADER);
  const sig = req.headers.get(SVC_SIG_HEADER);
  if (ts === null || !isValidRequestId(id) || !sig)
    return { ok: false, reason: "missing" };
  const now = req.nowS ?? Math.floor((req.clock ?? defaultClock).now() / 1000);
  if (!Number.isFinite(now) || Math.abs(now - ts) > SVC_MAX_SKEW_S)
    return { ok: false, reason: "stale" };
  const want = await hmacHex(
    secret,
    await svcCanonical(req.method, req.path, ts, id, req.body),
  );
  if (want.length !== sig.length) return { ok: false, reason: "bad_signature" };
  let diff = 0;
  for (let i = 0; i < want.length; i++)
    diff |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0 ? { ok: true, id } : { ok: false, reason: "bad_signature" };
}
