/**
 * Real RSA-2048 Cloudflare Access JWKS & RS256 JWT Digital Twin.
 *
 * Replaces static fake JWK stubs with real WebCrypto RSA-2048 keypairs, key rotation,
 * and RS256 JWT minting/forging compatible with `apps/observatory/src/staff.ts` (`AccessVerifier`).
 */
import { jsonResponse, parseJsonBody, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { MockSessionState } from "../state.ts";

export interface CfAccessKeyEntry {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JsonWebKey & { kid: string; alg: "RS256"; use: "sig" };
  createdAtMs: number;
}

export interface CfAccessTwinState {
  team: string;
  aud: string;
  issuer: string;
  activeKid: string;
  keys: Map<string, CfAccessKeyEntry>;
  rogueKey?: CryptoKey;
  keySeq: number;
  ready?: Promise<void>;
}

export interface CfAccessMintOptions {
  email: string;
  aud?: string | string[];
  iss?: string;
  exp?: number;
  iat?: number;
  nbf?: number;
  amr?: string[];
  kid?: string;
  tamperSignature?: boolean;
  useRogueKey?: boolean;
}

const cfAccessStates = new WeakMap<MockSessionState, CfAccessTwinState>();

function b64urlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
  return bytes.toString("base64url");
}

async function generateRsa2048Entry(kid: string, nowMs: number): Promise<CfAccessKeyEntry> {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([0x01, 0x00, 0x01]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return {
    kid,
    privateKey: pair.privateKey,
    publicJwk: {
      kty: "RSA",
      n: exported.n,
      e: exported.e,
      kid,
      alg: "RS256",
      use: "sig",
    },
    createdAtMs: nowMs,
  };
}

export function getCfAccessTwinState(state: MockSessionState): CfAccessTwinState {
  let st = cfAccessStates.get(state);
  if (!st) {
    const team = "twin-team";
    st = {
      team,
      aud: "twin-observatory-aud-0001",
      issuer: `https://${team}.cloudflareaccess.com`,
      activeKid: "",
      keys: new Map(),
      keySeq: 0,
    };
    cfAccessStates.set(state, st);
  }
  return st;
}

export async function ensureCfAccessKeys(state: MockSessionState, nowMs = state.startMs): Promise<CfAccessTwinState> {
  const st = getCfAccessTwinState(state);
  if (st.keys.size > 0) return st;
  if (!st.ready) {
    st.ready = (async () => {
      st.keySeq += 1;
      const kid = `twin-cf-access-kid-${st.keySeq}`;
      const entry = await generateRsa2048Entry(kid, nowMs);
      st.keys.set(kid, entry);
      st.activeKid = kid;
      const rogue = await generateRsa2048Entry("rogue", nowMs);
      st.rogueKey = rogue.privateKey;
    })();
  }
  await st.ready;
  return st;
}

export async function rotateCfAccessKey(
  state: MockSessionState,
  nowMs: number,
  opts: { keepPrevious?: boolean } = {},
): Promise<string> {
  const st = await ensureCfAccessKeys(state, nowMs);
  st.keySeq += 1;
  const kid = `twin-cf-access-kid-${st.keySeq}`;
  const entry = await generateRsa2048Entry(kid, nowMs);
  if (!opts.keepPrevious) {
    st.keys.clear();
  }
  st.keys.set(kid, entry);
  st.activeKid = kid;
  return kid;
}

export async function mintCfAccessJwt(
  state: MockSessionState,
  nowMs: number,
  opts: CfAccessMintOptions,
): Promise<string> {
  const st = await ensureCfAccessKeys(state, nowMs);
  const nowSec = Math.floor(nowMs / 1000);
  const kid = opts.kid ?? st.activeKid;
  const entry = st.keys.get(kid) ?? st.keys.get(st.activeKid)!;
  const headerPart = b64urlEncode(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
  const claims: Record<string, unknown> = {
    email: opts.email,
    aud: opts.aud ?? [st.aud],
    iss: opts.iss ?? st.issuer,
    iat: opts.iat ?? nowSec,
    nbf: opts.nbf ?? nowSec - 5,
    exp: opts.exp ?? nowSec + 3600,
    ...(opts.amr ? { amr: opts.amr } : {}),
  };
  const payloadPart = b64urlEncode(JSON.stringify(claims));
  const signingInput = `${headerPart}.${payloadPart}`;
  const signingKey = opts.useRogueKey && st.rogueKey ? st.rogueKey : entry.privateKey;
  const sigBuf = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signingKey, new TextEncoder().encode(signingInput)),
  );
  if (opts.tamperSignature && sigBuf.byteLength > 0) {
    sigBuf[0] = sigBuf[0]! ^ 0xff;
  }
  return `${signingInput}.${b64urlEncode(sigBuf)}`;
}

export function summarizeCfAccessState(state: MockSessionState): Record<string, unknown> {
  const st = getCfAccessTwinState(state);
  return {
    team: st.team,
    aud: st.aud,
    issuer: st.issuer,
    activeKid: st.activeKid || null,
    keyCount: st.keys.size,
    kids: [...st.keys.keys()],
  };
}

export async function handleCfAccessRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const nowMs = ctx.registry.clock.now();

  if ((path === "/cf-access/cdn-cgi/access/certs" || path === "/cdn-cgi/access/certs") && req.method === "GET") {
    const st = await ensureCfAccessKeys(ctx.state, nowMs);
    const keys = [...st.keys.values()].map((k) => k.publicJwk);
    const certs = keys.map((k) => ({ kid: k.kid, cert: "" }));
    return {
      service: "cf_access",
      response: jsonResponse({
        keys,
        public_cert: certs[certs.length - 1] ?? { kid: st.activeKid, cert: "" },
        public_certs: certs,
      }),
      responseSummary: { keyCount: keys.length, activeKid: st.activeKid },
    };
  }

  if (path === "/_mock/cf-access/config" && req.method === "POST") {
    const st = await ensureCfAccessKeys(ctx.state, nowMs);
    const body = await parseJsonBody(req);
    const team = strField(body, "team").trim();
    const aud = strField(body, "aud").trim();
    if (team) {
      st.team = team;
      const host = team.replace(/^https?:\/\//, "").replace(/\/.*$/, "").toLowerCase();
      st.issuer = `https://${host.includes(".") ? host : `${host}.cloudflareaccess.com`}`;
    }
    if (aud) st.aud = aud;
    return {
      service: "cf_access",
      response: jsonResponse({ ok: true, ...summarizeCfAccessState(ctx.state) }),
    };
  }

  if (path === "/_mock/cf-access/rotate" && req.method === "POST") {
    const body = await parseJsonBody(req);
    const kid = await rotateCfAccessKey(ctx.state, nowMs, { keepPrevious: body.keepPrevious === true });
    return {
      service: "cf_access",
      response: jsonResponse({ ok: true, kid, ...summarizeCfAccessState(ctx.state) }),
    };
  }

  if (path === "/_mock/cf-access/mint" && req.method === "POST") {
    const body = await parseJsonBody(req);
    const email = strField(body, "email", "staff@ntwrk.party");
    const amr = Array.isArray(body.amr) ? body.amr.map(String) : undefined;
    const token = await mintCfAccessJwt(ctx.state, nowMs, {
      email,
      ...(typeof body.aud === "string" || Array.isArray(body.aud) ? { aud: body.aud as string | string[] } : {}),
      ...(typeof body.iss === "string" ? { iss: body.iss } : {}),
      ...(typeof body.exp === "number" ? { exp: body.exp } : {}),
      ...(amr ? { amr } : {}),
      ...(body.tamperSignature === true ? { tamperSignature: true } : {}),
      ...(body.useRogueKey === true ? { useRogueKey: true } : {}),
    });
    return {
      service: "cf_access",
      response: jsonResponse({ ok: true, token }),
    };
  }

  return null;
}
