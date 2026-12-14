import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readCappedText } from "@thenetwork/platform/src/body.ts";

export const sha256hex = (s: string) => createHash("sha256").update(s).digest("hex");
export const randomToken = (prefix = "") => prefix + randomBytes(32).toString("base64url");
export const randomId = () => randomBytes(16).toString("base64url");

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** PKCE S256 (RFC 7636 4.6): BASE64URL(SHA256(ASCII(code_verifier))) == code_challenge. */
export function pkceS256(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}
/** RFC 7636 4.1: 43-128 characters of [A-Z a-z 0-9 - . _ ~]. */
export const validVerifier = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9\-._~]{43,128}$/.test(v);
/** A canonical S256 challenge is 43 base64url characters (32 bytes, 2 trailing zero bits). */
export const validChallenge = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9\-_]{42}[AEIMQUYcgkosw048]$/.test(v);

export const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...NO_STORE, ...headers } });
}

export const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A form body (application/x-www-form-urlencoded), at most 16 KiB. Undefined when it is not one. */
export async function readForm(req: Request, options?: { repeatableField: string }): Promise<URLSearchParams | undefined> {
  const mediaType = (req.headers.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (mediaType !== "application/x-www-form-urlencoded") return undefined;
  const text = await readCappedText(req, 16_384);
  if (text === "too_large") return undefined;
  const form = new URLSearchParams(text);
  // RFC 6749 3.1 / 3.2: a parameter must not appear more than once.
  const seen = new Set<string>();
  for (const key of form.keys()) {
    if (key === options?.repeatableField) continue;
    if (seen.has(key)) return undefined;
    seen.add(key);
  }
  return form;
}

/** A JSON object body of at most 16 KiB, or undefined. */
function hasDuplicateJsonKeys(text: string): boolean {
  const stack: { keys: Set<string> | null; expectKey: boolean }[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top?.keys && top.expectKey) {
        let key: string;
        try { key = JSON.parse(text.slice(i, j + 1)) as string; } catch { return false; }
        if (top.keys.has(key)) return true;
        top.keys.add(key);
        top.expectKey = false;
      }
      i = j + 1;
    } else if (ch === "{") { stack.push({ keys: new Set(), expectKey: true }); i++; }
    else if (ch === "[") { stack.push({ keys: null, expectKey: false }); i++; }
    else if (ch === "}" || ch === "]") { stack.pop(); i++; }
    else if (ch === ",") { const top = stack[stack.length - 1]; if (top?.keys) top.expectKey = true; i++; }
    else i++;
  }
  return false;
}

export async function readJson(req: Request): Promise<Record<string, unknown> | undefined> {
  const text = await readCappedText(req, 16_384);
  if (text === "too_large" || hasDuplicateJsonKeys(text)) return undefined;
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

export function cookieValue(header: string | null, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return undefined; }
    }
  }
  return undefined;
}

export const isLoopbackHost = (hostname: string) => {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host === "localhost" || (host.endsWith(".localhost") && !host.startsWith(".") && !host.includes(".."))
    || host === "127.0.0.1" || host === "[::1]" || host === "::1";
};
