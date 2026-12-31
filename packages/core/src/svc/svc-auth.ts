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

// The canonical string is newline-joined (method, path, ts, id, body hash),
// so a method or path carrying a newline can shift field boundaries: the
// signature for (GET, "/a\nb") is byte-identical to the one for
// ("GET\n/a", "b"), and a signature minted for one request would verify
// for the other. The request id already bans CR/LF for the same reason;
// method and path must too. A method is an HTTP token and a request path
// carries no whitespace or controls (those are percent-encoded on the wire).
const SVC_METHOD_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
function isValidMethodPath(method: string, path: string): boolean {
  return (
    typeof method === "string" &&
    SVC_METHOD_RE.test(method) &&
    typeof path === "string" &&
    path.length > 0 &&
    !/[\s\u0000-\u001f\u007f]/.test(path)
  );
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
  if (!isValidMethodPath(req.method, req.path))
    throw new Error("svcSign method/path must be single-line (no whitespace or controls)");
  const ts = req.nowS ?? Math.floor((req.clock ?? defaultClock).now() / 1000);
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
  if (!isValidMethodPath(req.method, req.path))
    return { ok: false, reason: "bad_signature" };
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
