import { createHash } from "node:crypto";
import { isLoopbackHostname } from "@thenetwork/core";
import { readCapped } from "../../platform/src/body.ts";
import { SVC_MIN_SECRET, svcSign, svcVerify } from "../../core/src/svc/svc-auth.ts";

export interface ProfileReviewProofTransportOptions {
  origin: string; secret: string; now: () => number; development?: boolean; fetch?: typeof fetch;
}

const MAX_SVC_UNIX_S = 999_999_999_999;
const CONFIG_ERROR = "Profile review proof requires an exact trusted origin and service secret";

export function profileReviewProofTransport(o: ProfileReviewProofTransportOptions) {
  if (!o || typeof o.origin !== "string" || typeof o.secret !== "string"
    || new TextEncoder().encode(o.secret).byteLength < SVC_MIN_SECRET) throw new Error(CONFIG_ERROR);
  let origin: URL;
  try { origin = new URL(o.origin); } catch { throw new Error(CONFIG_ERROR); }
  const loopback = isLoopbackHostname(origin.hostname);
  const protocolOk = loopback
    ? Boolean(o.development) && (origin.protocol === "http:" || origin.protocol === "https:")
    : origin.protocol === "https:";
  if (!protocolOk || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== "/") {
    throw new Error(CONFIG_ERROR);
  }
  return async (path: string, id: string, payload: unknown): Promise<{ value: unknown; selectorSha256: string; now: number } | null> => {
    const before = o.now();
    if (!Number.isSafeInteger(before) || before < 0 || Math.floor(before / 1000) > MAX_SVC_UNIX_S
      || !/^\/api\/internal\/network\/profile-review-(?:owner|source|disconnect|withdrawal)$/u.test(path)) return null;
    let body: string | undefined;
    try { body = JSON.stringify(payload); } catch { return null; }
    if (typeof body !== "string" || new TextEncoder().encode(body).byteLength > 16 * 1024) return null;
    const serialized = body;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<null>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(null); }, 3000); });
    try {
      const request = (async () => {
        const response = await (o.fetch ?? fetch)(origin.origin + path, { method: "POST", redirect: "manual", signal: controller.signal,
          headers: { "Content-Type": "application/json", ...await svcSign(o.secret, { method: "POST", path, id, body: serialized, nowS: Math.floor(before / 1000) }) }, body: serialized });
        if (controller.signal.aborted || response.status !== 200) return null;
        const bytes = await readCapped(response, 16 * 1024);
        if (controller.signal.aborted || bytes === "too_large") return null;
        const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        const after = o.now();
        if (!Number.isSafeInteger(after) || after < before || Math.floor(after / 1000) > MAX_SVC_UNIX_S) return null;
        const signature = await svcVerify(o.secret, { method: "POST", path, headers: response.headers, body: raw, nowS: Math.floor(after / 1000) });
        if (!signature.ok || signature.id !== `${id}:proof`) return null;
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
        return { value: parsed, selectorSha256: createHash("sha256").update(serialized).digest("hex"), now: after };
      })().catch(() => null);
      return await Promise.race([request, deadline]);
    } finally { clearTimeout(timer!); controller.abort(); }
  };
}
