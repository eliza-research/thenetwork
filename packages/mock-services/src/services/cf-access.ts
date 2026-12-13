/**
 * Real RSA-2048 Cloudflare Access JWKS & RS256 JWT Digital Twin.
 *
 * Replaces static fake JWK stubs with real WebCrypto RSA-2048 keypairs, self-signed
 * X.509 PEM certificates, key rotation, and RS256 JWT minting/forging compatible with
 * `apps/observatory/src/staff.ts` (`AccessVerifier`) and real Cloudflare Access certs.
 */
import { jsonResponse, parseJsonBody, sha256Hex, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { MockSessionState } from "../state.ts";

export interface CfAccessKeyEntry {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JsonWebKey & { kid: string; alg: "RS256"; use: "sig" };
  certPem: string;
  createdAtMs: number;
}

export interface CfAccessTwinState {
  team: string;
  domain: string;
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
  team?: string;
  iss?: string;
  exp?: number;
  expSec?: number;
  iat?: number;
  iatSec?: number;
  nbf?: number;
  nbfSec?: number;
  amr?: string[];
  kid?: string;
  tamperSignature?: boolean;
  useRogueKey?: boolean;
  forge?: boolean;
  country?: string;
}

export type MockCfAccessMintOptions = CfAccessMintOptions;

const cfAccessStates = new WeakMap<MockSessionState, CfAccessTwinState>();

function b64urlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
  return bytes.toString("base64url");
}

function derLength(len: number): Uint8Array {
  if (len < 0x80) return Uint8Array.from([len]);
  const bytes: number[] = [];
  let rem = len;
  while (rem > 0) {
    bytes.unshift(rem & 0xff);
    rem >>= 8;
  }
  return Uint8Array.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Uint8Array): Uint8Array {
  const len = derLength(content.byteLength);
  const out = new Uint8Array(1 + len.byteLength + content.byteLength);
  out[0] = tag;
  out.set(len, 1);
  out.set(content, 1 + len.byteLength);
  return out;
}

function derConcat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function derSequence(...items: Uint8Array[]): Uint8Array {
  return derTag(0x30, derConcat(...items));
}

function derInteger(bytes: Uint8Array): Uint8Array {
  const needsPad = bytes.byteLength === 0 || (bytes[0]! & 0x80) !== 0;
  const content = needsPad ? derConcat(Uint8Array.from([0x00]), bytes) : bytes;
  return derTag(0x02, content);
}

function derBitString(bytes: Uint8Array): Uint8Array {
  return derTag(0x03, derConcat(Uint8Array.from([0x00]), bytes));
}

function derUtcTime(date: Date): Uint8Array {
  const pad = (n: number) => String(n).padStart(2, "0");
  const s =
    `${String(date.getUTCFullYear()).slice(-2)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, new TextEncoder().encode(s));
}

function derCommonName(cn: string): Uint8Array {
  const oidCn = derTag(0x06, Uint8Array.from([0x55, 0x04, 0x03]));
  const value = derTag(0x0c, new TextEncoder().encode(cn));
  return derSequence(derTag(0x31, derSequence(oidCn, value)));
}

function derPositiveInt(n: number): Uint8Array {
  const bytes: number[] = [];
  let rem = Math.max(1, Math.floor(n));
  while (rem > 0) {
    bytes.unshift(rem & 0xff);
    rem = Math.floor(rem / 256);
  }
  return derInteger(Uint8Array.from(bytes));
}

async function buildSelfSignedCertPem(
  pair: CryptoKeyPair,
  cn: string,
  serialNum: number,
  nowMs: number,
): Promise<string> {
  const spkiDer = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  const sha256WithRsaAlg = derSequence(
    derTag(0x06, Uint8Array.from([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b])),
    derTag(0x05, new Uint8Array(0)),
  );
  const version = derTag(0xa0, derInteger(Uint8Array.from([0x02])));
  const serial = derPositiveInt(serialNum);
  const name = derCommonName(cn);
  const validity = derSequence(
    derUtcTime(new Date(nowMs - 86_400_000)),
    derUtcTime(new Date(nowMs + 365 * 86_400_000)),
  );
  const tbs = derSequence(version, serial, sha256WithRsaAlg, name, validity, name, spkiDer);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new Uint8Array(tbs)));
  const certDer = derSequence(tbs, sha256WithRsaAlg, derBitString(sig));
  const b64 = Buffer.from(certDer).toString("base64");
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`;
}

function normalizeCfDomain(team?: string): string {
  const raw = (team ?? "twin-team").trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/:\d+$/, "").replace(/\.$/, "").toLowerCase();
  if (!raw) return "twin-team.cloudflareaccess.com";
  return raw.includes(".") ? raw : `${raw}.cloudflareaccess.com`;
}

async function generateRsa2048Entry(
  kid: string,
  domain: string,
  serialNum: number,
  nowMs: number,
): Promise<CfAccessKeyEntry> {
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
  const certPem = await buildSelfSignedCertPem(pair, domain, serialNum, nowMs);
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
    certPem,
    createdAtMs: nowMs,
  };
}

export function getCfAccessTwinState(state: MockSessionState): CfAccessTwinState {
  let st = cfAccessStates.get(state);
  if (!st) {
    const team = "twin-team";
    const domain = normalizeCfDomain(team);
    st = {
      team,
      domain,
      aud: "twin-observatory-aud-tag",
      issuer: `https://${domain}`,
      activeKid: "",
      keys: new Map(),
      keySeq: 0,
    };
    cfAccessStates.set(state, st);
  }
  return st;
}

export async function ensureCfAccessKeys(
  state: MockSessionState,
  nowMs = state.startMs,
  team?: string,
  aud?: string,
): Promise<CfAccessTwinState> {
  const st = getCfAccessTwinState(state);
  if (st.keys.size > 0) return st;
  if (team?.trim()) {
    st.domain = normalizeCfDomain(team);
    st.team = st.domain.replace(/\.cloudflareaccess\.com$/i, "");
    st.issuer = `https://${st.domain}`;
  }
  if (aud?.trim()) {
    st.aud = aud.trim();
  }
  if (!st.ready) {
    st.ready = (async () => {
      st.keySeq += 1;
      const kid = `twin-cf-access-kid-${st.keySeq}`;
      const entry = await generateRsa2048Entry(kid, st.domain, st.keySeq, nowMs);
      st.keys.set(kid, entry);
      st.activeKid = kid;
      const rogue = await generateRsa2048Entry("twin-cf-access-rogue", st.domain, 9999, nowMs);
      st.rogueKey = rogue.privateKey;
    })();
  }
  await st.ready;
  return st;
}

export async function getCfAccessJwks(
  state: MockSessionState,
  nowMs = state.startMs,
): Promise<{
  keys: Array<JsonWebKey & { kid: string; alg: "RS256"; use: "sig" }>;
  public_cert: { kid: string; cert: string };
  public_certs: Array<{ kid: string; cert: string }>;
}> {
  const st = await ensureCfAccessKeys(state, nowMs);
  const entries = [...st.keys.values()];
  const active = st.keys.get(st.activeKid) ?? entries[entries.length - 1]!;
  return {
    keys: entries.map((k) => k.publicJwk),
    public_cert: { kid: active.kid, cert: active.certPem },
    public_certs: entries.map((k) => ({ kid: k.kid, cert: k.certPem })),
  };
}

export async function rotateCfAccessKey(
  state: MockSessionState,
  nowMs: number,
  opts: { keepPrevious?: boolean; team?: string } = {},
): Promise<{ kid: string; kids: string[]; keyCount: number }> {
  const st = await ensureCfAccessKeys(state, nowMs, opts.team);
  const domain = opts.team ? normalizeCfDomain(opts.team) : st.domain;
  st.keySeq += 1;
  const kid = `twin-cf-access-kid-${st.keySeq}`;
  const entry = await generateRsa2048Entry(kid, domain, st.keySeq, nowMs);
  if (opts.keepPrevious === false) {
    st.keys.clear();
  }
  st.keys.set(kid, entry);
  st.activeKid = kid;
  return { kid, kids: [...st.keys.keys()], keyCount: st.keys.size };
}

export async function mintCfAccessJwt(
  state: MockSessionState,
  nowMs: number,
  opts: CfAccessMintOptions,
): Promise<{ token: string; kid: string; issuer: string; aud: string | string[]; email: string }> {
  const st = await ensureCfAccessKeys(
    state,
    nowMs,
    opts.team,
    typeof opts.aud === "string" ? opts.aud : undefined,
  );
  const nowSec = Math.floor(nowMs / 1000);
  const forged = opts.forge === true || opts.useRogueKey === true;
  const targetKid = opts.kid?.trim() || st.activeKid;
  const entry = opts.kid?.trim() ? st.keys.get(opts.kid.trim()) : st.keys.get(st.activeKid);
  if (!entry && !forged) {
    throw new Error(`Unknown CF Access kid: ${opts.kid}`);
  }
  const issuer = opts.iss ?? (opts.team ? `https://${normalizeCfDomain(opts.team)}` : st.issuer);
  const aud = Array.isArray(opts.aud) ? [...new Set(opts.aud.map((a) => a.trim()).filter(Boolean))] : opts.aud?.trim() ? [opts.aud.trim()] : [st.aud];
  const wholeSec = (v: number | undefined, fallback: number) => v !== undefined && Number.isFinite(v) ? Math.floor(v) : fallback;
  const iat = wholeSec(opts.iatSec ?? opts.iat, nowSec);
  const exp = wholeSec(opts.expSec ?? opts.exp, nowSec + 3600);
  const nbfRaw = opts.nbfSec ?? opts.nbf;
  const nbf = nbfRaw !== undefined && Number.isFinite(nbfRaw) ? Math.floor(nbfRaw) : undefined;
  const email = opts.email.trim().toLowerCase();
  const sub = sha256Hex(`cf-access-sub:${email}`).slice(0, 32);
  const identityNonce = sha256Hex(`cf-access-nonce:${email}:${iat}`).slice(0, 16);

  const headerPart = b64urlEncode(JSON.stringify({ alg: "RS256", typ: "JWT", kid: targetKid }));
  const claims: Record<string, unknown> = {
    aud,
    email,
    iss: issuer,
    iat,
    exp,
    ...(nbf !== undefined ? { nbf } : {}),
    amr: opts.amr ? [...new Set(opts.amr.map((a) => a.trim()).filter(Boolean))] : ["mfa", "pwd"],
    type: "app",
    sub,
    identity_nonce: identityNonce,
    country: opts.country?.trim().toUpperCase() || "US",
  };
  const payloadPart = b64urlEncode(JSON.stringify(claims));
  const signingInput = `${headerPart}.${payloadPart}`;
  const signingKey = forged && st.rogueKey ? st.rogueKey : entry!.privateKey;
  const sigBuf = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signingKey, new TextEncoder().encode(signingInput)),
  );
  if (opts.tamperSignature && sigBuf.byteLength > 0) {
    sigBuf[0] = (sigBuf[0]! ^ 0xff) & 0xff;
  }
  return {
    token: `${signingInput}.${b64urlEncode(sigBuf)}`,
    kid: targetKid,
    issuer,
    aud,
    email,
  };
}

export function summarizeCfAccessState(state: MockSessionState): Record<string, unknown> {
  const st = getCfAccessTwinState(state);
  return {
    team: st.team,
    domain: st.domain,
    aud: st.aud,
    issuer: st.issuer,
    activeKid: st.activeKid || null,
    keyCount: st.keys.size,
    kids: [...st.keys.keys()],
  };
}

/**
 * Canonical owner of the `/_mock/cf-access/*` control plane (config, rotate, mint).
 * Dispatched only from the `/_mock/*` router in `index.ts`; `handleCfAccessRequest` serves the public
 * `/cf-access/*` surface and never handles `/_mock/*` paths.
 */
export async function handleCfAccessControlRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<Response | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const nowMs = ctx.registry.clock.now();

  if (path === "/_mock/cf-access/config" && req.method === "POST") {
    const body = await parseJsonBody(req);
    const team = strField(body, "team").trim() || undefined;
    const aud = strField(body, "aud").trim() || undefined;
    const st = await ensureCfAccessKeys(ctx.state, nowMs, team, aud);
    if (team) {
      st.domain = normalizeCfDomain(team);
      st.team = st.domain.replace(/\.cloudflareaccess\.com$/i, "");
      st.issuer = `https://${st.domain}`;
    }
    if (aud) st.aud = aud;
    const iss = strField(body, "issuer").trim() || strField(body, "iss").trim();
    if (iss) st.issuer = iss;
    return jsonResponse({ ok: true, ...summarizeCfAccessState(ctx.state) }, 200);
  }

  if (path === "/_mock/cf-access/rotate" && req.method === "POST") {
    const body = await parseJsonBody(req);
    const rotated = await rotateCfAccessKey(ctx.state, nowMs, {
      keepPrevious: body.keepPrevious !== false,
      team: strField(body, "team").trim() || undefined,
    });
    return jsonResponse({ ok: true, ...rotated, ...summarizeCfAccessState(ctx.state) }, 200);
  }

  if (path === "/_mock/cf-access/mint" && req.method === "POST") {
    const body = await parseJsonBody(req);
    const email = strField(body, "email").trim().toLowerCase();
    if (!email || !email.includes("@")) {
      return jsonResponse({ ok: false, error: "valid email is required" }, 400);
    }
    const aud = Array.isArray(body.aud)
      ? [...new Set(body.aud.map((a) => String(a).trim()).filter(Boolean))]
      : typeof body.aud === "string" && body.aud.trim()
        ? body.aud.trim()
        : undefined;
    const amr = Array.isArray(body.amr) ? [...new Set(body.amr.map((a) => String(a).trim()).filter(Boolean))] : undefined;
    try {
      const minted = await mintCfAccessJwt(ctx.state, nowMs, {
        email,
        aud,
        team: strField(body, "team").trim() || undefined,
        iss: strField(body, "iss").trim() || undefined,
        exp: typeof body.exp === "number" && Number.isFinite(body.exp) ? body.exp : undefined,
        expSec: typeof body.expSec === "number" && Number.isFinite(body.expSec) ? body.expSec : undefined,
        iat: typeof body.iat === "number" && Number.isFinite(body.iat) ? body.iat : undefined,
        iatSec: typeof body.iatSec === "number" && Number.isFinite(body.iatSec) ? body.iatSec : undefined,
        nbf: typeof body.nbf === "number" && Number.isFinite(body.nbf) ? body.nbf : undefined,
        nbfSec: typeof body.nbfSec === "number" && Number.isFinite(body.nbfSec) ? body.nbfSec : undefined,
        country: strField(body, "country").trim() || undefined,
        amr,
        kid: strField(body, "kid").trim() || undefined,
        forge: body.forge === true,
        useRogueKey: body.useRogueKey === true,
        tamperSignature: body.tamperSignature === true,
      });
      return jsonResponse({ ok: true, ...minted }, 200);
    } catch (err) {
      return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  }

  return null;
}

export async function handleCfAccessRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const nowMs = ctx.registry.clock.now();

  if ((path === "/cf-access/cdn-cgi/access/certs" || path === "/cdn-cgi/access/certs") && req.method === "GET") {
    const jwks = await getCfAccessJwks(ctx.state, nowMs);
    return {
      service: "cf_access",
      response: jsonResponse(jwks, 200, {
        "cache-control": "public, max-age=14400, must-revalidate, no-transform",
      }),
      responseSummary: { keyCount: jwks.keys.length, activeKid: jwks.public_cert.kid },
    };
  }

  if (path === "/cf-access/__control/mint" && req.method === "POST") {
    const body = await parseJsonBody(req);
    const st = await ensureCfAccessKeys(ctx.state, nowMs);
    const nowSec = Math.floor(nowMs / 1000);
    const email = strField(body, "email", "staff@ntwrk.party").trim().toLowerCase() || "staff@ntwrk.party";
    const aud = Array.isArray(body.aud)
      ? [...new Set(body.aud.map((a) => String(a).trim()).filter(Boolean))]
      : [strField(body, "aud", st.aud).trim() || st.aud];
    const iss = strField(body, "iss", st.issuer).trim() || st.issuer;
    const iatSec = typeof body.iatSec === "number" ? body.iatSec : typeof body.iat === "number" ? body.iat : nowSec;
    const expSec = typeof body.expSec === "number" ? body.expSec : typeof body.exp === "number" ? body.exp : nowSec + 3600;
    const nbfSec = typeof body.nbfSec === "number" ? body.nbfSec : typeof body.nbf === "number" ? body.nbf : undefined;
    const amr = Array.isArray(body.amr) ? [...new Set(body.amr.map((a) => String(a).trim()).filter(Boolean))] : ["mfa", "pwd"];
    const minted = await mintCfAccessJwt(ctx.state, nowMs, {
      aud,
      email,
      iss,
      iatSec,
      expSec,
      nbfSec,
      amr,
      kid: strField(body, "kid").trim() || undefined,
      forge: body.forge === true,
      useRogueKey: body.useRogueKey === true,
      tamperSignature: body.tamperSignature === true,
    });
    return {
      service: "cf_access",
      response: jsonResponse({ ok: true, jwt: minted.token, kid: minted.kid }),
      responseSummary: { minted: true, kid: minted.kid },
    };
  }

  return null;
}
