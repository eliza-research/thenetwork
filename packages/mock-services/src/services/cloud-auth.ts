/**
 * Eliza Cloud PKCE S256 SSO & Network Delegation Digital Twin.
 *
 * Wire-compatible with:
 * - `packages/platform/src/cloud-delegation.ts` (`/api/auth/sso-bridge/network-exchange`, `/network-validate`)
 * - `tests/e2e/browser-cloud-join.e2e.test.ts` (`/network/sign-in`, `/cloud/authorize`)
 *
 * Routes:
 * - GET  /cloud/authorize (alias /cloud/network/sign-in)
 *   -> Renders semantic HTML SSO sign-in/approval form or auto-redirects when `auto=1`
 * - POST /cloud/authorize
 *   -> Issues single-use `enso_<64hex>` PKCE code and 303 redirects to `<networkSite>/api/auth/cloud/callback`
 * - POST /cloud/api/auth/sso-bridge/network-exchange
 *   -> Verifies PKCE S256 `SHA256(codeVerifier) === challenge`, consumes single-use code, issues `ensd_*` proof
 * - POST /cloud/api/auth/sso-bridge/network-validate
 *   -> Validates stored `ensd_*` proof and returns current identity
 */

import { createHash } from "node:crypto";
import { jsonResponse, parseFormBody, parseJsonBody, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { MockSessionState } from "../state.ts";

export interface CloudAuthCodeRecord {
  code: string;
  challenge: string;
  state: string;
  networkSite: string;
  userId: string;
  organizationId: string;
  stewardUserId: string;
  e164: string;
  createdAtMs: number;
  expiresAtMs: number;
  consumed: boolean;
}

export interface CloudDelegationProofRecord {
  proof: string;
  identity: Record<string, unknown>;
  revoked: boolean;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface CloudAuthTwinState {
  codes: Map<string, CloudAuthCodeRecord>;
  proofs: Map<string, CloudDelegationProofRecord>;
}

const cloudAuthStates = new WeakMap<MockSessionState, CloudAuthTwinState>();

export function createCloudAuthTwinState(): CloudAuthTwinState {
  return {
    codes: new Map(),
    proofs: new Map(),
  };
}

export function getCloudAuthTwinState(state: MockSessionState): CloudAuthTwinState {
  const attached = (state as { cloudAuthState?: CloudAuthTwinState }).cloudAuthState;
  if (attached) return attached;
  let s = cloudAuthStates.get(state);
  if (!s) {
    s = createCloudAuthTwinState();
    cloudAuthStates.set(state, s);
  }
  return s;
}

export function summarizeCloudAuthState(state: MockSessionState): Record<string, unknown> {
  const st = getCloudAuthTwinState(state);
  return {
    issuedCodes: st.codes.size,
    activeProofs: [...st.proofs.values()].filter((p) => !p.revoked).length,
  };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function makeHexCode(seed: number, seq: number): string {
  return `enso_${createHash("sha256").update(`cloud-code:${seed}:${seq}`).digest("hex")}`;
}

function makeDelegationProof(seed: number, seq: number): string {
  return `ensd_${createHash("sha256").update(`cloud-proof:${seed}:${seq}`).digest("hex")}`;
}

function pkceMatches(verifier: string, challenge: string): boolean {
  const hex = createHash("sha256").update(verifier).digest("hex");
  const b64url = createHash("sha256").update(verifier).digest("base64url");
  return challenge === hex || challenge === b64url;
}

function parseSafeCallbackUrl(rawTarget: string, pathOverride?: string): URL | null {
  try {
    const parsed = pathOverride ? new URL(pathOverride, rawTarget) : new URL(rawTarget);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function handleCloudAuthRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/cloud/")) return null;

  const nowMs = ctx.registry.clock.now();
  const st = getCloudAuthTwinState(ctx.state);

  // ---- Interactive HTML Authorize / Sign-In ----
  if ((path === "/cloud/authorize" || path === "/cloud/network/sign-in") && req.method === "GET") {
    const challenge = url.searchParams.get("challenge") ?? url.searchParams.get("code_challenge") ?? "";
    const stateParam = url.searchParams.get("state") ?? "";
    const networkSite = url.searchParams.get("networkSite") ?? url.searchParams.get("redirect_uri") ?? "http://127.0.0.1:5103";
    const defaultPhone = url.searchParams.get("phone") ?? "+12125550170";

    if (url.searchParams.get("auto") === "1" && challenge && stateParam) {
      const callback = parseSafeCallbackUrl(networkSite, "/api/auth/cloud/callback");
      if (!callback) {
        return {
          service: "cloud_auth",
          response: jsonResponse({ error: "invalid_redirect_uri" }, 400),
        };
      }
      ctx.state.seq += 1;
      const code = makeHexCode(ctx.state.seed, ctx.state.seq);
      st.codes.set(code, {
        code,
        challenge,
        state: stateParam,
        networkSite,
        userId: `cloud_user_${ctx.state.seed}_${ctx.state.seq}`,
        organizationId: "org_eliza_twin",
        stewardUserId: `steward_${ctx.state.seed}`,
        e164: defaultPhone,
        createdAtMs: nowMs,
        expiresAtMs: nowMs + 300_000,
        consumed: false,
      });
      callback.search = new URLSearchParams({ code, state: stateParam }).toString();
      return {
        service: "cloud_auth",
        response: new Response(null, { status: 303, headers: { location: callback.href, "cache-control": "no-store" } }),
        responseSummary: { redirect: callback.pathname, issuedCode: true },
      };
    }

    const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Eliza Cloud Sign-In (Twin)</title></head>
<body>
  <header role="banner"><h1>Sign in with Eliza Cloud</h1></header>
  <main>
    <p>Authorize your verified phone to continue to ${escapeHtml(networkSite)}.</p>
    <form method="POST" action="/cloud/authorize" aria-label="Eliza Cloud authorization">
      <input type="hidden" name="challenge" value="${escapeHtml(challenge)}" />
      <input type="hidden" name="state" value="${escapeHtml(stateParam)}" />
      <input type="hidden" name="networkSite" value="${escapeHtml(networkSite)}" />
      <label for="cloud-phone">Verified phone</label>
      <input id="cloud-phone" name="phone" type="tel" value="${escapeHtml(defaultPhone)}" required />
      <button type="submit">Approve Cloud Sign-In</button>
    </form>
  </main>
</body>
</html>`;
    return {
      service: "cloud_auth",
      response: new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } }),
    };
  }

  if ((path === "/cloud/authorize" || path === "/cloud/network/sign-in") && req.method === "POST") {
    const form = await parseFormBody(req);
    const challenge = form.challenge || form.code_challenge || "";
    const stateParam = form.state ?? "";
    const rawTarget = form.networkSite || form.redirect_uri || "http://127.0.0.1:5103";
    const phone = form.phone || "+12125550170";
    const decision = (form.decision || "approve").toLowerCase();
    const buildCallback = (): URL | null => {
      if (form.redirect_uri) return parseSafeCallbackUrl(form.redirect_uri);
      return parseSafeCallbackUrl(rawTarget, "/api/auth/cloud/callback");
    };
    if (decision === "deny") {
      const callback = buildCallback();
      if (!callback) {
        return {
          service: "cloud_auth",
          response: jsonResponse({ error: "invalid_redirect_uri" }, 400),
        };
      }
      callback.searchParams.set("error", "access_denied");
      if (stateParam) callback.searchParams.set("state", stateParam);
      return {
        service: "cloud_auth",
        response: new Response(null, { status: 302, headers: { location: callback.href, "cache-control": "no-store" } }),
        responseSummary: { denied: true, callback: callback.pathname },
      };
    }
    if (!challenge || !stateParam) {
      return { service: "cloud_auth", response: jsonResponse({ error: "challenge and state are required" }, 400) };
    }
    const callback = buildCallback();
    if (!callback) {
      return {
        service: "cloud_auth",
        response: jsonResponse({ error: "invalid_redirect_uri" }, 400),
      };
    }
    ctx.state.seq += 1;
    const code = makeHexCode(ctx.state.seed, ctx.state.seq);
    st.codes.set(code, {
      code,
      challenge,
      state: stateParam,
      networkSite: rawTarget,
      userId: `cloud_user_${ctx.state.seed}_${ctx.state.seq}`,
      organizationId: "org_eliza_twin",
      stewardUserId: `steward_${ctx.state.seed}`,
      e164: phone,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + 300_000,
      consumed: false,
    });
    callback.searchParams.set("code", code);
    callback.searchParams.set("state", stateParam);
    return {
      service: "cloud_auth",
      response: new Response(null, { status: 303, headers: { location: callback.href, "cache-control": "no-store" } }),
      responseSummary: { issuedCode: true, callback: callback.pathname },
    };
  }

  // ---- PKCE Code Exchange ----
  if (
    (path === "/cloud/api/auth/sso-bridge/network-exchange" ||
      path === "/cloud/api/auth/sso-bridge/network-delegation/exchange") &&
    req.method === "POST"
  ) {
    const body = await parseJsonBody(req);
    const code = strField(body, "code");
    const codeVerifier = strField(body, "codeVerifier");
    const rec = st.codes.get(code);
    if (!rec || rec.consumed || nowMs > rec.expiresAtMs || !pkceMatches(codeVerifier, rec.challenge)) {
      return {
        service: "cloud_auth",
        response: jsonResponse({ ok: false, error: "invalid_or_expired_code" }, 401),
        responseSummary: { ok: false },
      };
    }
    rec.consumed = true;
    ctx.state.seq += 1;
    const proof = makeDelegationProof(ctx.state.seed, ctx.state.seq);
    const target =
      body.target && typeof body.target === "object" && !Array.isArray(body.target)
        ? (body.target as Record<string, unknown>)
        : {};
    const identity = {
      ...target,
      version: 1,
      userId: rec.userId,
      organizationId: rec.organizationId,
      stewardUserId: rec.stewardUserId,
      e164: rec.e164,
      agentId: `personal:${rec.userId}`,
      issuedAt: Math.floor(nowMs / 1000),
      expiresAt: nowMs + 300_000,
    };
    st.proofs.set(proof, {
      proof,
      identity,
      revoked: false,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + 7 * 86_400_000,
    });
    return {
      service: "cloud_auth",
      response: jsonResponse({ ok: true, ...identity, identity, proof }, 200),
      responseSummary: { userId: rec.userId, issuedProof: true },
    };
  }

  if (
    (path === "/cloud/api/auth/sso-bridge/network-validate" ||
      path === "/cloud/api/auth/sso-bridge/network-delegation/validate") &&
    req.method === "POST"
  ) {
    const body = await parseJsonBody(req);
    const proof = strField(body, "proof");
    if (proof) {
      const rec = st.proofs.get(proof);
      if (!rec || rec.revoked || nowMs > rec.expiresAtMs) {
        return { service: "cloud_auth", response: jsonResponse({ ok: false, error: "invalid_proof" }, 403) };
      }
      return {
        service: "cloud_auth",
        response: jsonResponse({ ok: true, identity: rec.identity }, 200),
        responseSummary: { ok: true },
      };
    }

    const userId = strField(body, "userId");
    const organizationId = strField(body, "organizationId");
    const e164 = strField(body, "e164");
    const expiresAt = typeof body.expiresAt === "number" ? body.expiresAt : 0;
    const stewardUserId = strField(body, "stewardUserId");
    const issuedAt = typeof body.issuedAt === "number" ? body.issuedAt : 0;
    if (!userId || !organizationId || !e164 || expiresAt <= nowMs) {
      return { service: "cloud_auth", response: jsonResponse({ ok: false, error: "invalid_session" }, 403) };
    }
    const matching = [...st.proofs.values()].find((p) => p.identity.userId === userId);
    if (matching && matching.revoked) {
      return { service: "cloud_auth", response: jsonResponse({ ok: false, error: "revoked" }, 403) };
    }
    return {
      service: "cloud_auth",
      response: jsonResponse(
        {
          ok: true,
          identity: {
            userId,
            organizationId,
            e164,
            expiresAt,
            ...(stewardUserId ? { stewardUserId } : {}),
            ...(issuedAt ? { issuedAt } : {}),
          },
        },
        200,
      ),
      responseSummary: { ok: true },
    };
  }

  return {
    service: "cloud_auth",
    response: jsonResponse({ error: `Unhandled Cloud Auth route ${req.method} ${path}` }, 404),
  };
}
