import { createWavFixture } from "../../../../tools/vibestack/vibestack/emulate/fixtures.ts";
import { jsonResponse, md5Hex, numField, parseJsonBody, sha256Hex, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import { getLayer2State } from "../seeds/index.ts";
import type { MockServiceName, MockSessionState, RentAHumanBountyRecord } from "../state.ts";
import {
  dispatchRentAHumanWebhook,
  ensureSeededRentAHumanBounties,
  RENTAHUMAN_BUYER_FEE_RATE,
  syncRentAHumanBountyState,
} from "./rentahuman.ts";
import { handleEventsRequest } from "./events.ts";
import { getWebhooksSinkTwinState } from "./webhooks-sink.ts";

/** Minimal valid ISO-BMFF (MP4) ftyp+moov stub bytes written to S3 so generated video asset URLs return HTTP 200. */
const STUB_MP4_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
  0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
  0x00, 0x00, 0x00, 0x08, 0x6d, 0x6f, 0x6f, 0x76,
]);

/** Minimal valid MPEG-1 Layer 3 (MP3) frame sync header + silent frame payload. */
const STUB_MP3_FRAME = (() => {
  const buf = new Uint8Array(417);
  buf[0] = 0xff;
  buf[1] = 0xfb;
  buf[2] = 0x90;
  buf[3] = 0x00;
  return buf;
})();

function storeStubMediaMp4(ctx: ServiceContext, key: string): string {
  let bucket = ctx.state.s3Buckets.get("sim-media");
  if (!bucket) {
    bucket = new Map();
    ctx.state.s3Buckets.set("sim-media", bucket);
  }
  bucket.set(key, {
    key,
    body: new Uint8Array(STUB_MP4_BYTES),
    etag: `"${md5Hex(STUB_MP4_BYTES)}"`,
    contentType: "video/mp4",
    lastModifiedIso: ctx.registry.clock.iso(),
  });
  return `${ctx.baseUrl}/s3/sim-media/${key}`;
}

interface CfRsaKeyEntry {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JsonWebKey & { kid: string; alg: "RS256"; use: "sig" };
  certPem: string;
}

interface CfAccessKeyring {
  domain: string;
  issuer: string;
  aud: string;
  keySeq: number;
  keys: Map<string, CfRsaKeyEntry>;
  currentKey: CfRsaKeyEntry;
  rogueKey: CfRsaKeyEntry;
}

export interface MockCfAccessMintOptions {
  email: string;
  aud?: string | string[];
  team?: string;
  iss?: string;
  expSec?: number;
  iatSec?: number;
  nbfSec?: number;
  amr?: string[];
  kid?: string;
  forge?: boolean;
  tamperSignature?: boolean;
}

const cfAccessKeyrings = new WeakMap<MockSessionState, CfAccessKeyring>();

const b64urlEncode = (input: Uint8Array | string): string =>
  Buffer.from(typeof input === "string" ? Buffer.from(input, "utf8") : input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");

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

async function generateCfRsaKeyEntry(
  kid: string,
  domain: string,
  serialNum: number,
  nowMs: number,
): Promise<CfRsaKeyEntry> {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const certPem = await buildSelfSignedCertPem(pair, domain, serialNum, nowMs);
  return {
    kid,
    privateKey: pair.privateKey,
    publicJwk: {
      kty: jwk.kty,
      n: jwk.n,
      e: jwk.e,
      kid,
      alg: "RS256",
      use: "sig",
    },
    certPem,
  };
}

async function signCfRs256Jwt(
  privateKey: CryptoKey,
  kid: string,
  claims: Record<string, unknown>,
  tamperSignature = false,
): Promise<string> {
  const headerPart = b64urlEncode(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
  const payloadPart = b64urlEncode(JSON.stringify(claims));
  const signingInput = `${headerPart}.${payloadPart}`;
  const sigBuf = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(signingInput)),
  );
  if (tamperSignature && sigBuf.byteLength > 0) {
    sigBuf[0] = (sigBuf[0]! ^ 0xff) & 0xff;
  }
  return `${signingInput}.${b64urlEncode(sigBuf)}`;
}

function normalizeCfDomain(team?: string): string {
  const raw = (team ?? "twin-team").trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "").toLowerCase();
  if (!raw) return "twin-team.cloudflareaccess.com";
  return raw.includes(".") ? raw : `${raw}.cloudflareaccess.com`;
}

async function ensureCfAccessKeyring(
  state: MockSessionState,
  nowMs: number,
  team?: string,
  aud?: string,
): Promise<CfAccessKeyring> {
  let ring = cfAccessKeyrings.get(state);
  if (!ring) {
    const domain = normalizeCfDomain(team);
    const currentKey = await generateCfRsaKeyEntry("twin-cf-access-kid-1", domain, 1, nowMs);
    const rogueKey = await generateCfRsaKeyEntry("twin-cf-access-rogue", domain, 9999, nowMs);
    const keys = new Map<string, CfRsaKeyEntry>([[currentKey.kid, currentKey]]);
    ring = {
      domain,
      issuer: `https://${domain}`,
      aud: aud?.trim() || "twin-observatory-aud-tag",
      keySeq: 2,
      keys,
      currentKey,
      rogueKey,
    };
    cfAccessKeyrings.set(state, ring);
  }
  return ring;
}

export async function getCfAccessJwks(
  state: MockSessionState,
  nowMs: number,
): Promise<{
  keys: Array<JsonWebKey & { kid: string; alg: "RS256"; use: "sig" }>;
  public_cert: { kid: string; cert: string };
  public_certs: Array<{ kid: string; cert: string }>;
}> {
  const ring = await ensureCfAccessKeyring(state, nowMs);
  const entries = [...ring.keys.values()];
  return {
    keys: entries.map((k) => k.publicJwk),
    public_cert: { kid: ring.currentKey.kid, cert: ring.currentKey.certPem },
    public_certs: entries.map((k) => ({ kid: k.kid, cert: k.certPem })),
  };
}

export async function mintCfAccessJwt(
  state: MockSessionState,
  nowMs: number,
  opts: MockCfAccessMintOptions,
): Promise<{ token: string; kid: string; issuer: string; aud: string | string[]; email: string }> {
  const ring = await ensureCfAccessKeyring(state, nowMs, opts.team, typeof opts.aud === "string" ? opts.aud : undefined);
  const issuer = opts.iss ?? (opts.team ? `https://${normalizeCfDomain(opts.team)}` : ring.issuer);
  const aud = opts.aud ?? [ring.aud];
  const nowSec = Math.floor(nowMs / 1000);
  const claims: Record<string, unknown> = {
    aud,
    email: opts.email,
    iss: issuer,
    iat: opts.iatSec ?? nowSec,
    exp: opts.expSec ?? nowSec + 3600,
    ...(opts.nbfSec !== undefined ? { nbf: opts.nbfSec } : {}),
    amr: opts.amr ?? ["mfa", "pwd"],
    type: "app",
  };
  const entry = opts.kid ? ring.keys.get(opts.kid) : ring.currentKey;
  if (!entry && !opts.forge) {
    throw new Error(`Unknown CF Access kid: ${opts.kid}`);
  }
  const targetKid = opts.kid ?? ring.currentKey.kid;
  const signingKey = opts.forge ? ring.rogueKey.privateKey : entry!.privateKey;
  const token = await signCfRs256Jwt(signingKey, targetKid, claims, Boolean(opts.tamperSignature));
  return { token, kid: targetKid, issuer, aud, email: opts.email };
}

export async function rotateCfAccessKey(
  state: MockSessionState,
  nowMs: number,
  opts: { keepPrevious?: boolean; team?: string } = {},
): Promise<{ kid: string; kids: string[]; keyCount: number }> {
  const ring = await ensureCfAccessKeyring(state, nowMs, opts.team);
  const domain = opts.team ? normalizeCfDomain(opts.team) : ring.domain;
  const nextKid = `twin-cf-access-kid-${ring.keySeq++}`;
  const next = await generateCfRsaKeyEntry(nextKid, domain, ring.keySeq, nowMs);
  if (opts.keepPrevious === false) ring.keys.clear();
  ring.keys.set(next.kid, next);
  ring.currentKey = next;
  return { kid: next.kid, kids: [...ring.keys.keys()], keyCount: ring.keys.size };
}

export function summarizeCfAccessKeyring(state: MockSessionState): Record<string, unknown> {
  const ring = cfAccessKeyrings.get(state);
  if (!ring) {
    return {
      team: "twin-team",
      aud: "twin-observatory-aud-tag",
      issuer: "https://twin-team.cloudflareaccess.com",
      activeKid: null,
      keyCount: 0,
      kids: [],
    };
  }
  return {
    team: ring.domain.replace(/\.cloudflareaccess\.com$/i, ""),
    domain: ring.domain,
    aud: ring.aud,
    issuer: ring.issuer,
    activeKid: ring.currentKey.kid,
    keyCount: ring.keys.size,
    kids: [...ring.keys.keys()],
  };
}

export async function handleCfAccessControlRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<Response | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const nowMs = ctx.registry.clock.now();
  if (path === "/_mock/cf-access/config" && req.method === "POST") {
    const body = await parseJsonBody(req);
    const team = strField(body, "team") || undefined;
    const aud = strField(body, "aud") || undefined;
    const ring = await ensureCfAccessKeyring(ctx.state, nowMs, team, aud);
    if (team) {
      ring.domain = normalizeCfDomain(team);
      ring.issuer = `https://${ring.domain}`;
    }
    if (aud) ring.aud = aud;
    const iss = strField(body, "issuer") || strField(body, "iss");
    if (iss) ring.issuer = iss;
    return jsonResponse({ ok: true, ...summarizeCfAccessKeyring(ctx.state) }, 200);
  }
  if (path === "/_mock/cf-access/mint" && req.method === "POST") {
    const body = await parseJsonBody(req);
    const email = strField(body, "email").trim();
    if (!email || !email.includes("@")) {
      return jsonResponse({ ok: false, error: "valid email is required" }, 400);
    }
    const aud = Array.isArray(body.aud)
      ? body.aud.map(String)
      : typeof body.aud === "string" && body.aud.trim()
        ? body.aud.trim()
        : undefined;
    const amr = Array.isArray(body.amr) ? body.amr.map(String) : undefined;
    try {
      const minted = await mintCfAccessJwt(ctx.state, nowMs, {
        email,
        aud,
        team: strField(body, "team") || undefined,
        iss: strField(body, "iss") || undefined,
        expSec: typeof body.expSec === "number" ? body.expSec : undefined,
        iatSec: typeof body.iatSec === "number" ? body.iatSec : undefined,
        nbfSec: typeof body.nbfSec === "number" ? body.nbfSec : undefined,
        amr,
        kid: strField(body, "kid") || undefined,
        forge: body.forge === true,
        tamperSignature: body.tamperSignature === true,
      });
      return jsonResponse({ ok: true, ...minted }, 200);
    } catch (err) {
      return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  }
  if (path === "/_mock/cf-access/rotate" && req.method === "POST") {
    const body = await parseJsonBody(req);
    const rotated = await rotateCfAccessKey(ctx.state, nowMs, {
      keepPrevious: body.keepPrevious !== false,
      team: strField(body, "team") || undefined,
    });
    return jsonResponse({ ok: true, ...rotated }, 200);
  }
  return null;
}

export async function handleWebhooksSinkRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/webhooks-sink/")) return null;
  const nowMs = ctx.registry.clock.now();

  if (req.method === "POST" && (path === "/webhooks-sink/ops/alert" || path === "/webhooks-sink/alerts")) {
    const raw = await req.text();
    let parsed: Record<string, unknown>;
    try {
      const val: unknown = JSON.parse(raw);
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        return { service: "webhooks_sink", response: jsonResponse({ ok: false, error: "invalid_json" }, 400) };
      }
      parsed = val as Record<string, unknown>;
    } catch {
      return { service: "webhooks_sink", response: jsonResponse({ ok: false, error: "invalid_json" }, 400) };
    }
    const keys = Object.keys(parsed);
    const format = keys.length === 1 && keys[0] === "text" ? "slack" : "json";
    ctx.state.webhooksSink.alerts.push({ receivedAtMs: nowMs, format, body: parsed });
    getWebhooksSinkTwinState(ctx.state).events.push({
      kind: "alert",
      method: req.method,
      path,
      receivedAtMs: nowMs,
      bodyText: raw,
      bodyJson: parsed,
    });
    return { service: "webhooks_sink", response: jsonResponse({ ok: true }, 200), responseSummary: { format } };
  }

  if ((req.method === "GET" || req.method === "POST") && path === "/webhooks-sink/ops/heartbeat") {
    const raw = req.method === "POST" ? await req.text() : url.search;
    ctx.state.webhooksSink.opsHeartbeats.push({
      receivedAtMs: nowMs,
      method: req.method,
      path,
      query: url.search,
    });
    getWebhooksSinkTwinState(ctx.state).events.push({
      kind: "ops_heartbeat",
      method: req.method,
      path,
      receivedAtMs: nowMs,
      bodyText: raw,
      bodyJson: { query: url.search },
    });
    return { service: "webhooks_sink", response: new Response(null, { status: 204 }) };
  }

  if ((req.method === "GET" || req.method === "POST") && path === "/webhooks-sink/backup/heartbeat") {
    const raw = req.method === "POST" ? await req.text() : url.search;
    ctx.state.webhooksSink.backupHeartbeats.push({
      receivedAtMs: nowMs,
      method: req.method,
      path,
      query: url.search,
    });
    getWebhooksSinkTwinState(ctx.state).events.push({
      kind: "backup_heartbeat",
      method: req.method,
      path,
      receivedAtMs: nowMs,
      bodyText: raw,
      bodyJson: { query: url.search },
    });
    return { service: "webhooks_sink", response: new Response(null, { status: 204 }) };
  }

  if (req.method === "POST" && path === "/webhooks-sink/marketing/attribution") {
    const raw = await req.text();
    let parsed: Record<string, unknown>;
    try {
      const val: unknown = JSON.parse(raw);
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        return { service: "webhooks_sink", response: jsonResponse({ ok: false, error: "invalid_json" }, 400) };
      }
      parsed = val as Record<string, unknown>;
    } catch {
      return { service: "webhooks_sink", response: jsonResponse({ ok: false, error: "invalid_json" }, 400) };
    }
    ctx.state.webhooksSink.attributions.push({ receivedAtMs: nowMs, body: parsed });
    getWebhooksSinkTwinState(ctx.state).events.push({
      kind: "marketing_attribution",
      method: req.method,
      path,
      receivedAtMs: nowMs,
      bodyText: raw,
      bodyJson: parsed,
    });
    return { service: "webhooks_sink", response: jsonResponse({ ok: true }, 200) };
  }

  return {
    service: "webhooks_sink",
    response: jsonResponse({ ok: false, error: `Unknown sink path: ${req.method} ${path}` }, 404),
  };
}

function parseBodyText(rawText: string, contentType: string): Record<string, unknown> {
  if (!rawText.trim()) return {};
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(rawText);
    const out: Record<string, unknown> = {};
    for (const [k, v] of params.entries()) out[k] = v;
    return out;
  }
  try {
    const parsed: unknown = JSON.parse(rawText);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { value: parsed };
  } catch {
    const params = new URLSearchParams(rawText);
    const out: Record<string, unknown> = {};
    for (const [k, v] of params.entries()) out[k] = v;
    return Object.keys(out).length > 0 ? out : { raw: rawText.slice(0, 500) };
  }
}

function extractStripeMetadata(body: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  if (body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)) {
    for (const [k, v] of Object.entries(body.metadata as Record<string, unknown>)) {
      if (v !== undefined && v !== null) out[k] = String(v);
    }
  }
  for (const [k, v] of Object.entries(body)) {
    const match = /^metadata\[([^\]]+)\]$/.exec(k);
    if (match && v !== undefined && v !== null) {
      out[match[1]!] = String(v);
    }
  }
  return out;
}

function buildMockTurnstileApiScript(nonce: string, explicitOnly: boolean): string {
  const prefix = `mock-turnstile-token-${nonce}-`;
  return [
    "(function(){",
    "var s=0,w={},lastId=null;",
    `var prefix=${JSON.stringify(prefix)};`,
    `var explicitOnly=${explicitOnly ? "true" : "false"};`,
    "function resolveEl(el){",
    "if(!el)return null;",
    "if(typeof el==='string')return typeof document!=='undefined'&&typeof document.querySelector==='function'?document.querySelector(el):null;",
    "return el;",
    "}",
    "function fieldNameOf(o){",
    "return (o&&(o['response-field-name']||o.responseFieldName))||'cf-turnstile-response';",
    "}",
    "function shouldInjectField(o){",
    "return !(o&&(o['response-field']===false||o.responseField===false));",
    "}",
    "function makeToken(seq,o){",
    "var host=(typeof window!=='undefined'&&window.location&&window.location.hostname)?'@'+window.location.hostname:'';",
    "var act=(o&&o.action)?':'+String(o.action):'';",
    "return prefix+seq+host+act;",
    "}",
    "function failureMode(o){",
    "var mode=String((o&&(o.mode||o.cdata))||'').toLowerCase();",
    "if(mode==='fail'||mode==='error'||String((o&&o.sitekey)||'').indexOf('2x0000')===0)return 'fail';",
    "if(mode==='expired'||mode==='timeout')return 'expired';",
    "return '';",
    "}",
    "function upsertInput(node,id,name,token){",
    "if(!node||typeof document==='undefined'||typeof document.createElement!=='function')return null;",
    "var inp=typeof node.querySelector==='function'?node.querySelector('input[type=\"hidden\"][data-turnstile-mock]'):null;",
    "if(!inp){",
    "inp=document.createElement('input');",
    "inp.type='hidden';",
    "if(typeof inp.setAttribute==='function')inp.setAttribute('data-turnstile-mock',id);",
    "if(typeof node.appendChild==='function')node.appendChild(inp);",
    "}",
    "inp.name=name;",
    "inp.value=token;",
    "return inp;",
    "}",
    "function invokeFn(fn,arg){",
    "if(typeof fn==='string'&&typeof window!=='undefined'&&typeof window[fn]==='function')fn=window[fn];",
    "if(typeof fn==='function')fn(arg);",
    "}",
    "function scheduleDeliver(entry){",
    "if(entry.timer&&typeof clearTimeout==='function')clearTimeout(entry.timer);",
    "entry.timer=setTimeout(function(){",
    "if(!w[entry.id])return;",
    "var fm=failureMode(entry.opts);",
    "if(fm==='fail'){invokeFn(entry.opts['error-callback'],'110100');return;}",
    "if(fm==='expired'){invokeFn(entry.opts['expired-callback']);return;}",
    "invokeFn(entry.opts.callback,entry.token);",
    "},0);",
    "}",
    "function render(el,o){",
    "var opts=o||{};",
    "var node=resolveEl(el);",
    "var id='mock-ts-'+(++s);",
    "var fm=failureMode(opts);",
    "var token=fm?'':makeToken(s,opts);",
    "var name=fieldNameOf(opts);",
    "var inp=null;",
    "if(node){",
    "if(typeof node.setAttribute==='function'){",
    "node.setAttribute('data-turnstile-widget-id',id);",
    "if(opts.action)node.setAttribute('data-action',String(opts.action));",
    "}",
    "if(!fm&&shouldInjectField(opts))inp=upsertInput(node,id,name,token);",
    "}",
    "var entry={id:id,node:node,opts:opts,token:token,input:inp,timer:null};",
    "w[id]=entry;",
    "lastId=id;",
    "scheduleDeliver(entry);",
    "return id;",
    "}",
    "function findEntry(idOrEl){",
    "if(!idOrEl)return lastId?w[lastId]:null;",
    "if(typeof idOrEl==='string'&&w[idOrEl])return w[idOrEl];",
    "var node=resolveEl(idOrEl);",
    "if(node&&typeof node.getAttribute==='function'){",
    "var wid=node.getAttribute('data-turnstile-widget-id');",
    "if(wid&&w[wid])return w[wid];",
    "}",
    "return null;",
    "}",
    "function getResponse(idOrEl){var e=findEntry(idOrEl);return e?e.token:undefined;}",
    "function reset(idOrEl){",
    "var e=findEntry(idOrEl);if(!e)return;",
    "var fm=failureMode(e.opts);",
    "e.token=fm?'':makeToken(++s,e.opts);",
    "if(e.input)e.input.value=e.token;",
    "scheduleDeliver(e);",
    "}",
    "function remove(idOrEl){",
    "var e=findEntry(idOrEl);if(!e)return;",
    "if(e.timer&&typeof clearTimeout==='function')clearTimeout(e.timer);",
    "if(e.input&&e.input.parentNode&&typeof e.input.parentNode.removeChild==='function')e.input.parentNode.removeChild(e.input);",
    "if(e.node&&typeof e.node.removeAttribute==='function')e.node.removeAttribute('data-turnstile-widget-id');",
    "delete w[e.id];",
    "}",
    "function autoRender(){",
    "if(typeof document==='undefined'||typeof document.querySelectorAll!=='function')return;",
    "var nodes=document.querySelectorAll('.cf-turnstile');",
    "for(var i=0;i<nodes.length;i++){",
    "var n=nodes[i];",
    "if(typeof n.getAttribute==='function'&&n.getAttribute('data-turnstile-widget-id'))continue;",
    "var ds=n.dataset||{};",
    "render(n,{",
    "sitekey:(typeof n.getAttribute==='function'&&n.getAttribute('data-sitekey'))||ds.sitekey||'',",
    "action:(typeof n.getAttribute==='function'&&n.getAttribute('data-action'))||ds.action||'',",
    "cdata:(typeof n.getAttribute==='function'&&n.getAttribute('data-cdata'))||ds.cdata||'',",
    "callback:(typeof n.getAttribute==='function'&&n.getAttribute('data-callback'))||ds.callback,",
    "'error-callback':(typeof n.getAttribute==='function'&&n.getAttribute('data-error-callback'))||ds.errorCallback,",
    "'expired-callback':(typeof n.getAttribute==='function'&&n.getAttribute('data-expired-callback'))||ds.expiredCallback,",
    "'response-field':(typeof n.getAttribute==='function'&&n.getAttribute('data-response-field')==='false')?false:true,",
    "'response-field-name':(typeof n.getAttribute==='function'&&n.getAttribute('data-response-field-name'))||ds.responseFieldName||'cf-turnstile-response'",
    "});",
    "}",
    "}",
    "if(typeof window!=='undefined'){window.turnstile={render:render,reset:reset,remove:remove,getResponse:getResponse};}",
    "if(!explicitOnly&&typeof document!=='undefined'){",
    "if(document.readyState==='loading'&&typeof document.addEventListener==='function'){document.addEventListener('DOMContentLoaded',autoRender,{once:true});}",
    "else{autoRender();}",
    "}",
    "})();",
  ].join("");
}

export async function handleOpsRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const nowMs = ctx.registry.clock.now();

  if (path === "/turnstile/v0/api.js" && req.method === "GET") {
    const scriptNonce = ctx.registry.nextId(ctx.state, "ts");
    const explicitOnly = url.searchParams.get("render") === "explicit";
    const widgetScript = buildMockTurnstileApiScript(scriptNonce, explicitOnly);
    return {
      service: "turnstile",
      response: new Response(widgetScript, {
        status: 200,
        headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-store" },
      }),
    };
  }

  if (path === "/turnstile/v0/siteverify" && req.method === "POST") {
    const rawText = await req.text();
    const form = parseBodyText(rawText, req.headers.get("content-type") ?? "");
    const secret = strField(form, "secret").trim();
    const token = strField(form, "response").trim();
    const idempotencyKeyTs = strField(form, "idempotency_key").trim();
    const actionFromForm = strField(form, "action").trim();
    const cdataFromForm = strField(form, "cdata").trim();
    const tokenActionMatch = /^mock-turnstile-token-(?:[a-zA-Z0-9_-]+-)?\d+(?:@[^:]+)?:(.+)$/.exec(token);
    const tokenHostMatch = /^mock-turnstile-token-(?:[a-zA-Z0-9_-]+-)?\d+@([^:]+)/.exec(token);
    const resolvedAction = actionFromForm || tokenActionMatch?.[1] || "";

    if (!secret) {
      return {
        service: "turnstile",
        response: jsonResponse({ success: false, "error-codes": ["missing-input-secret"] }, 200),
        requestSummary: { hasSecret: false, hasToken: token.length > 0 },
        responseSummary: { success: false, errorCode: "missing-input-secret" },
      };
    }

    const configuredSite = ctx.state.turnstileSites.get(secret);
    const invalidSecret =
      secret.startsWith("invalid_") ||
      secret.startsWith("bad_") ||
      (ctx.state.turnstileSites.size > 0 && !configuredSite);
    if (invalidSecret) {
      return {
        service: "turnstile",
        response: jsonResponse({ success: false, "error-codes": ["invalid-input-secret"] }, 200),
        requestSummary: { hasSecret: true, hasToken: token.length > 0 },
        responseSummary: { success: false, errorCode: "invalid-input-secret" },
      };
    }

    if (!token) {
      return {
        service: "turnstile",
        response: jsonResponse({ success: false, "error-codes": ["missing-input-response"] }, 200),
        requestSummary: { hasSecret: true, hasToken: false },
        responseSummary: { success: false, errorCode: "missing-input-response" },
      };
    }

    const forceFail = token === "fail" || token.startsWith("invalid_") || token.startsWith("fail-");
    if (forceFail) {
      return {
        service: "turnstile",
        response: jsonResponse({ success: false, "error-codes": ["invalid-input-response"] }, 200),
        requestSummary: { hasSecret: true, hasToken: true },
        responseSummary: { success: false, errorCode: "invalid-input-response" },
      };
    }

    const singleUse = configuredSite?.singleUse !== false;
    const replayKey = `${secret}:${token}`;
    const idemReplayKey = idempotencyKeyTs ? `${replayKey}:idem:${idempotencyKeyTs}` : "";
    if (singleUse && ctx.state.turnstileUsedTokens.has(replayKey) && (!idemReplayKey || !ctx.state.turnstileUsedTokens.has(idemReplayKey))) {
      return {
        service: "turnstile",
        response: jsonResponse({ success: false, "error-codes": ["timeout-or-duplicate"] }, 200),
        requestSummary: { hasSecret: true, hasToken: true },
        responseSummary: { success: false, errorCode: "timeout-or-duplicate" },
      };
    }
    if (singleUse) {
      ctx.state.turnstileUsedTokens.add(replayKey);
      if (idemReplayKey) ctx.state.turnstileUsedTokens.add(idemReplayKey);
    }

    let headerHostname = "";
    const originOrReferer = req.headers.get("origin") ?? req.headers.get("referer") ?? "";
    if (originOrReferer) {
      try {
        headerHostname = new URL(originOrReferer).hostname;
      } catch {
      }
    }
    const secretLower = secret.toLowerCase();
    const secretAppHostname = secretLower.includes("slop")
      ? "slop.date"
      : secretLower.includes("peon")
        ? "peon.biz"
        : secretLower.includes("friends")
          ? "friends.help"
          : secretLower.includes("ntwrk")
            ? "ntwrk.party"
            : "";
    // Never trust client-supplied body `hostname` (Turnstile hardening).
    const hostname =
      configuredSite?.hostname ??
      (tokenHostMatch?.[1] || headerHostname || secretAppHostname || "ntwrk.party");
    const body = {
      success: true,
      challenge_ts: new Date(nowMs).toISOString(),
      hostname,
      "error-codes": [],
      ...(resolvedAction ? { action: resolvedAction } : {}),
      ...(cdataFromForm ? { cdata: cdataFromForm } : {}),
      metadata: {
        result_with_testing_key:
          secret.startsWith("1x0000") || secret.startsWith("2x0000") || secret.startsWith("3x0000"),
      },
    };
    return {
      service: "turnstile",
      response: jsonResponse(body, 200),
      requestSummary: { hasSecret: true, hasToken: true },
      responseSummary: { success: true, hostname },
    };
  }

  if (!path.startsWith("/ops/")) return null;

  if (path.startsWith("/ops/luma/v1/")) {
    const delegatedUrl = new URL(url.toString());
    delegatedUrl.pathname = `/events/luma${path.slice("/ops/luma".length)}`;
    const delegated = await handleEventsRequest(ctx, req, delegatedUrl);
    if (delegated) return delegated;
  }

  const isStripe = path.startsWith("/ops/stripe/");
  const isLuma = path.startsWith("/ops/luma/");
  const serviceName: MockServiceName = isStripe
    ? "stripe"
    : isLuma
      ? "luma"
      : path.startsWith("/ops/rentahuman/")
        ? "rentahuman"
        : path.startsWith("/ops/elevenlabs/")
          ? "elevenlabs"
          : path.startsWith("/ops/hedra/")
            ? "hedra"
            : path.startsWith("/ops/heygen/")
              ? "heygen"
              : path.startsWith("/ops/kling/")
                ? "kling"
                : path.startsWith("/ops/runway/")
                  ? "runway"
                  : path.startsWith("/ops/lob/")
                    ? "lob"
                    : path.startsWith("/ops/printful/")
                      ? "printful"
                      : path.startsWith("/ops/fourover/")
                        ? "fourover"
                        : path.startsWith("/ops/tremendous/")
                          ? "tremendous"
                          : "ops";

  const rawText = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
  const body = req.method === "GET" || req.method === "HEAD"
    ? {}
    : parseBodyText(rawText, req.headers.get("content-type") ?? "");
  const bodyHash = sha256Hex(rawText);

  const idempotencyKey = req.headers.get("idempotency-key")?.trim() || undefined;
  const idemStoreKey = idempotencyKey ? `${path}:${idempotencyKey}` : undefined;
  if (idemStoreKey && req.method === "POST") {
    const cached = ctx.state.opsIdempotency.get(idemStoreKey);
    if (cached) {
      if (cached.bodyHash !== bodyHash) {
        if (isStripe) {
          const err = {
            error: {
              type: "idempotency_error",
              code: "idempotency_key_in_use",
              message: "Keys for idempotent requests can only be used with the same parameters they were first used with.",
            },
          };
          return {
            service: "stripe",
            response: jsonResponse(err, 400),
            responseSummary: { idempotencyConflict: true },
          };
        }
        return {
          service: serviceName,
          response: jsonResponse(
            {
              error: "idempotency_conflict",
              message: "Idempotency-Key already used with a different request payload",
            },
            409,
          ),
          responseSummary: { idempotencyConflict: true },
        };
      }
      return {
        service: serviceName,
        response: jsonResponse(cached.response, cached.status, { "idempotent-replayed": "true" }),
        responseSummary: { replayed: true },
      };
    }
  }

  const saveIdem = (response: Record<string, unknown>, status = 200): void => {
    if (idemStoreKey) {
      ctx.state.opsIdempotency.set(idemStoreKey, { bodyHash, status, response });
    }
  };

  if (path === "/ops/luma/public/v1/event/create" && req.method === "POST") {
    const id = ctx.registry.nextId(ctx.state, "evt_luma");
    const name = strField(body, "name", "Community Gathering");
    const startAt = strField(body, "start_at", new Date(nowMs + 86_400_000).toISOString());
    const endAt = strField(body, "end_at", new Date(nowMs + 93_600_000).toISOString());
    const geoObj =
      (body.geo_address_info && typeof body.geo_address_info === "object"
        ? (body.geo_address_info as Record<string, unknown>)
        : body.geo_address_json && typeof body.geo_address_json === "object"
          ? (body.geo_address_json as Record<string, unknown>)
          : undefined);
    const rawCityHint = [
      strField(body, "city"),
      geoObj ? strField(geoObj, "city") : "",
      geoObj ? strField(geoObj, "city_state") : "",
      geoObj ? strField(geoObj, "full_address") : "",
      strField(body, "geo_address_json"),
      strField(body, "timezone"),
    ].join(" ").toLowerCase();
    const resolvedCity: "nyc" | "sf" | "la" | "chicago" | "miami" =
      rawCityHint.includes("chicago")
        ? "chicago"
        : rawCityHint.includes("miami")
          ? "miami"
          : rawCityHint.includes("san francisco") || /\bsf\b/.test(rawCityHint)
            ? "sf"
            : rawCityHint.includes("los angeles") || /\bla\b/.test(rawCityHint)
              ? "la"
              : "nyc";
    const rec = {
      api_id: id,
      id,
      name,
      city: resolvedCity,
      start_at: startAt,
      end_at: endAt,
      url: `https://lu.ma/${id}`,
    };
    ctx.state.opsRecords.set(id, { id, provider: "luma", kind: "event", idempotencyKey, payload: rec, createdAtMs: nowMs });
    const l2 = getLayer2State(ctx.state);
    const parsedStart = Date.parse(startAt);
    const parsedEnd = Date.parse(endAt);
    const cityLabels: Record<typeof resolvedCity, string> = {
      nyc: "New York, NY",
      sf: "San Francisco, CA",
      la: "Los Angeles, CA",
      chicago: "Chicago, IL",
      miami: "Miami, FL",
    };
    l2.events.set(id, {
      id,
      site: "luma",
      city: resolvedCity,
      neighborhood: strField(body, "neighborhood", "Downtown"),
      title: name,
      description: strField(body, "description", `Luma event: ${name}`),
      venueName: (geoObj ? strField(geoObj, "name") || strField(geoObj, "address") : "") || strField(body, "geo_address_json") || "Community Venue",
      venueAddress: (geoObj ? strField(geoObj, "full_address") : "") || cityLabels[resolvedCity],
      startsAtMs: Number.isFinite(parsedStart) ? parsedStart : nowMs + 86_400_000,
      endsAtMs: Number.isFinite(parsedEnd) ? parsedEnd : nowMs + 93_600_000,
      priceCents: 0,
      audienceCeiling: "adult_18",
      vettedAllAges: false,
      tags: ["luma", "community", resolvedCity],
      url: rec.url,
      guests: [],
    });
    saveIdem(rec);
    return { service: "luma", response: jsonResponse(rec, 200), responseSummary: { api_id: id, city: resolvedCity } };
  }

  if (path === "/ops/luma/public/v1/event/get" && req.method === "GET") {
    const apiId = url.searchParams.get("api_id") ?? "";
    const rec = ctx.state.opsRecords.get(apiId);
    if (!rec || rec.provider !== "luma") {
      return { service: "luma", response: jsonResponse({ error: "event_not_found" }, 404) };
    }
    return { service: "luma", response: jsonResponse({ event: rec.payload }, 200) };
  }

  const lumaGetMatch = /^\/ops\/luma\/public\/v1\/event\/([^/]+)$/.exec(path);
  if (lumaGetMatch && req.method === "GET") {
    const id = decodeURIComponent(lumaGetMatch[1]!);
    const rec = ctx.state.opsRecords.get(id);
    if (!rec || rec.provider !== "luma") {
      return { service: "luma", response: jsonResponse({ error: "event_not_found" }, 404) };
    }
    return { service: "luma", response: jsonResponse({ event: rec.payload }, 200) };
  }

  if (path === "/ops/luma/public/v1/event/rsvp" && req.method === "POST") {
    const eventId = strField(body, "event_api_id") || strField(body, "event_id") || "evt_luma_1";
    const guestEmail = strField(body, "email", "guest@example.test");
    const guestName = strField(body, "name", "Sim Guest");
    const guestPhone = strField(body, "phone", "") || undefined;
    const approvalStatusRaw = strField(body, "approval_status", "approved");
    const guestStatus: "approved" | "pending_approval" | "waitlist" | "declined" =
      approvalStatusRaw === "pending_approval" || approvalStatusRaw === "waitlist" || approvalStatusRaw === "declined"
        ? approvalStatusRaw
        : "approved";
    const guestId = ctx.registry.nextId(ctx.state, "gst");
    const l2 = getLayer2State(ctx.state);
    const ev = l2.events.get(eventId);
    if (ev) {
      ev.guests.push({
        id: guestId,
        eventId: ev.id,
        firstName: guestName.split(/\s+/)[0] || guestName,
        fullName: guestName,
        email: guestEmail,
        phone: guestPhone,
        status: guestStatus,
        registrationAnswers: [],
        registeredAtMs: nowMs,
      });
    }
    const webhookPayload = {
      type: "guest.registered",
      data: {
        api_id: guestId,
        event_api_id: eventId,
        user_email: guestEmail,
        user_name: guestName,
        approval_status: guestStatus,
        registered_at: new Date(nowMs).toISOString(),
      },
    };
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "luma", "guest.registered", webhookPayload);
    return {
      service: "luma",
      response: jsonResponse({ ok: true, deliveries: deliveries.length, persisted: Boolean(ev), data: webhookPayload.data }, 200),
      webhookTriggered: deliveries.map((d) => d.deliveryId),
    };
  }

  if (path === "/ops/rentahuman/api/mcp" && req.method === "POST") {
    const rpcId = body.id ?? ctx.registry.nextId(ctx.state, "rpc");
    const method = strField(body, "method", "");
    const params = (body.params as Record<string, unknown> | undefined) ?? {};
    const mcpSessionId = req.headers.get("mcp-session-id") || `rah-sess-${ctx.state.seed}`;
    const mcpHeaders = { "mcp-session-id": mcpSessionId };

    if (method === "initialize") {
      return {
        service: "rentahuman",
        response: jsonResponse(
          {
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              protocolVersion: strField(params, "protocolVersion", "2025-03-26"),
              serverInfo: { name: "rentahuman-mcp-twin", version: "1.0.0" },
              capabilities: { tools: {} },
            },
          },
          200,
          mcpHeaders,
        ),
        requestSummary: { rpcMethod: method },
      };
    }

    if (method === "notifications/initialized") {
      return {
        service: "rentahuman",
        response: new Response(null, { status: 202, headers: mcpHeaders }),
        requestSummary: { rpcMethod: method },
      };
    }

    if (method === "tools/list") {
      return {
        service: "rentahuman",
        response: jsonResponse(
          {
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              tools: [
                { name: "create_bounty", description: "Create a field ops bounty" },
                { name: "get_bounty", description: "Fetch bounty state by bounty_id" },
                { name: "list_bounties", description: "List all open and completed bounties" },
                { name: "claim_bounty", description: "Assign a worker to a bounty" },
                { name: "submit_proof", description: "Attach proof artifact URL to a bounty" },
                { name: "approve_proof", description: "Approve submitted proof and mark completed" },
              ],
            },
          },
          200,
          mcpHeaders,
        ),
      };
    }

    if (method && method !== "tools/call") {
      return {
        service: "rentahuman",
        response: jsonResponse(
          {
            jsonrpc: "2.0",
            id: rpcId,
            error: { code: -32601, message: `Method not found: ${method}` },
          },
          200,
          mcpHeaders,
        ),
        requestSummary: { rpcMethod: method },
      };
    }

    const effectiveMethod = method || "tools/call";
    const toolName = strField(params, "name", "");
    const args = (params.arguments as Record<string, unknown> | undefined) ?? {};

    if (!toolName) {
      return {
        service: "rentahuman",
        response: jsonResponse(
          {
            jsonrpc: "2.0",
            id: rpcId,
            error: { code: -32602, message: "Missing tool name in params.name" },
          },
          200,
          mcpHeaders,
        ),
      };
    }

    const forceRpcError = args.force_error === true || strField(args, "title").includes("[rpc_error]");
    if (forceRpcError) {
      return {
        service: "rentahuman",
        response: jsonResponse(
          {
            jsonrpc: "2.0",
            id: rpcId,
            error: { code: -32001, message: "RentAHuman tool execution rejected" },
          },
          200,
          mcpHeaders,
        ),
        responseSummary: { rpcError: -32001 },
      };
    }

    if (toolName === "get_bounty") {
      const targetId = strField(args, "bounty_id") || strField(args, "bountyId");
      const bounty = ctx.state.rentahumanBounties.get(targetId);
      if (!bounty) {
        return {
          service: "rentahuman",
          response: jsonResponse(
            {
              jsonrpc: "2.0",
              id: rpcId,
              error: { code: -32004, message: `Bounty ${targetId} not found` },
            },
            200,
            mcpHeaders,
          ),
        };
      }
      return {
        service: "rentahuman",
        response: jsonResponse({ jsonrpc: "2.0", id: rpcId, result: { bounty_id: bounty.bountyId, ...bounty } }, 200, mcpHeaders),
      };
    }

    if (toolName === "list_bounties") {
      ensureSeededRentAHumanBounties(ctx.state, nowMs);
      const cityArg = (strField(args, "city") || strField(args, "location")).trim().toLowerCase();
      const kwArg = (strField(args, "keywords") || strField(args, "query") || strField(args, "q")).trim().toLowerCase();
      const limit = Math.max(1, Math.min(100, numField(args, "limit", 50)));
      const page = Math.max(1, Math.floor(numField(args, "page", 1) || 1));
      const filtered = [...ctx.state.rentahumanBounties.values()]
        .filter((b) => !cityArg || b.city.toLowerCase() === cityArg || cityArg.includes(b.city.toLowerCase()))
        .filter((b) => !kwArg || `${b.title} ${b.brief} ${b.neighborhood} ${b.city}`.toLowerCase().includes(kwArg));
      const bounties = filtered.slice((page - 1) * limit, page * limit);
      const payload = { bounties, total: filtered.length, page };
      return {
        service: "rentahuman",
        response: jsonResponse(
          {
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
              bounties,
            },
          },
          200,
          mcpHeaders,
        ),
        responseSummary: { count: bounties.length },
      };
    }

    if (toolName === "claim_bounty" || toolName === "submit_proof" || toolName === "approve_proof") {
      const targetId = strField(args, "bounty_id") || strField(args, "bountyId");
      const bounty = ctx.state.rentahumanBounties.get(targetId);
      if (!bounty) {
        return {
          service: "rentahuman",
          response: jsonResponse(
            {
              jsonrpc: "2.0",
              id: rpcId,
              error: { code: -32004, message: `Bounty ${targetId} not found` },
            },
            200,
            mcpHeaders,
          ),
        };
      }
      let webhookEvent = "bounty.updated";
      if (toolName === "claim_bounty") {
        bounty.status = "claimed";
        bounty.workerId = strField(args, "worker_id", ctx.registry.nextId(ctx.state, "wrk"));
        webhookEvent = "bounty.claimed";
      } else if (toolName === "submit_proof") {
        bounty.status = "proof_submitted";
        bounty.proofUrl = strField(args, "proof_url", `${ctx.baseUrl}/s3/proofs/${bounty.bountyId}.jpg`);
        webhookEvent = "bounty.proof_submitted";
      } else {
        bounty.status = "approved";
        webhookEvent = "bounty.proof_approved";
      }
      bounty.updatedAtMs = nowMs;
      syncRentAHumanBountyState(ctx.state, bounty);
      const deliveries = await dispatchRentAHumanWebhook(ctx, webhookEvent, {
        bounty_id: bounty.bountyId,
        status: bounty.status,
        ...(bounty.workerId ? { worker_id: bounty.workerId } : {}),
        ...(bounty.proofUrl ? { proof_url: bounty.proofUrl } : {}),
      });
      return {
        service: "rentahuman",
        response: jsonResponse(
          {
            jsonrpc: "2.0",
            id: rpcId,
            result: { bounty_id: bounty.bountyId, tool: toolName, status: bounty.status, worker_id: bounty.workerId, proof_url: bounty.proofUrl },
          },
          200,
          mcpHeaders,
        ),
        responseSummary: { bounty_id: bounty.bountyId, status: bounty.status },
        ...(deliveries.length ? { webhookTriggered: deliveries } : {}),
      };
    }

    if (toolName !== "create_bounty") {
      return {
        service: "rentahuman",
        response: jsonResponse(
          {
            jsonrpc: "2.0",
            id: rpcId,
            error: { code: -32601, message: `Unknown tool: ${toolName}` },
          },
          200,
          mcpHeaders,
        ),
      };
    }

    const payObj = args.pay && typeof args.pay === "object" && !Array.isArray(args.pay)
      ? (args.pay as Record<string, unknown>)
      : {};
    const locationObj = args.location && typeof args.location === "object" && !Array.isArray(args.location)
      ? (args.location as Record<string, unknown>)
      : {};

    if (args.dryRun === true) {
      const payAmount = typeof payObj.amount === "number" && Number.isInteger(payObj.amount) ? payObj.amount : 0;
      const proof = args.proof && typeof args.proof === "object" && !Array.isArray(args.proof)
        ? (args.proof as Record<string, unknown>)
        : {};
      const proofTypes = Array.isArray(proof.types) ? proof.types : [];
      if (
        effectiveMethod !== "tools/call" ||
        toolName !== "create_bounty" ||
        "confirm" in args ||
        payAmount <= 0 ||
        payObj.type !== "fixed" ||
        typeof payObj.estimatedHours !== "number" ||
        !locationObj.city ||
        !locationObj.country ||
        locationObj.isRemoteAllowed !== false ||
        !proof.criteria ||
        !proofTypes.some((t) => t === "photo" || t === "video" || t === "link")
      ) {
        return {
          service: "rentahuman",
          response: jsonResponse({ error: "invalid preview arguments" }, 400, mcpHeaders),
          responseSummary: { invalidPreview: true },
        };
      }
      const totalAmount = payAmount + Math.round(payAmount * RENTAHUMAN_BUYER_FEE_RATE);
      return {
        service: "rentahuman",
        response: jsonResponse(
          {
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              structuredContent: {
                dryRun: {
                  preview: { status: "draft", funding: { status: "unfunded" } },
                  cost: { total: { amount: totalAmount, currency: "usd" } },
                },
              },
            },
          },
          200,
          mcpHeaders,
        ),
        responseSummary: { dryRun: true, totalAmount },
      };
    }

    const bountyId = ctx.registry.nextId(ctx.state, "rah");
    const totalEscrowUsd = numField(args, "total_escrow_usd", 0);
    const payAmount = typeof payObj.amount === "number" && payObj.amount > 0 ? payObj.amount : 0;
    const explicitCents = numField(args, "budget_cents", 0) || numField(args, "budgetCents", 0);
    const budgetCents = Math.max(
      0,
      explicitCents > 0
        ? Math.round(explicitCents)
        : payAmount > 0
          ? Math.round(payAmount + Math.round(payAmount * RENTAHUMAN_BUYER_FEE_RATE))
          : totalEscrowUsd > 0
            ? Math.round(totalEscrowUsd * 100)
            : 5000,
    );
    const bounty: RentAHumanBountyRecord = {
      bountyId,
      title: strField(args, "title", "Field Task"),
      brief: strField(args, "description") || strField(args, "brief"),
      city: strField(locationObj, "city") || strField(args, "city", "nyc"),
      neighborhood: strField(locationObj, "neighborhood") || strField(args, "neighborhood", "West Village"),
      budgetCents,
      status: "open",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    ctx.state.rentahumanBounties.set(bountyId, bounty);
    syncRentAHumanBountyState(ctx.state, bounty);
    const resp = {
      jsonrpc: "2.0",
      id: rpcId,
      result: {
        bounty_id: bountyId,
        tool: toolName,
        method: effectiveMethod,
        status: "open",
        created_at: new Date(nowMs).toISOString(),
        structuredContent: {
          bountyId,
          status: "open",
          isChargeUnread: false,
          charge: {
            amount: bounty.budgetCents,
            currency: "usd",
          },
        },
      },
    };
    ctx.state.opsRecords.set(bountyId, { id: bountyId, provider: "rentahuman", kind: toolName, idempotencyKey, payload: body, createdAtMs: nowMs });
    saveIdem(resp);
    const deliveries = await dispatchRentAHumanWebhook(ctx, "bounty.created", {
      bounty_id: bountyId,
      status: "open",
      budget_cents: bounty.budgetCents,
    });
    return {
      service: "rentahuman",
      response: jsonResponse(resp, 200, mcpHeaders),
      responseSummary: { bounty_id: bountyId },
      ...(deliveries.length ? { webhookTriggered: deliveries } : {}),
    };
  }

  if (path === "/ops/printful/orders" && req.method === "POST") {
    const id = ctx.registry.nextId(ctx.state, "pf");
    const confirmed = url.searchParams.get("confirm") === "1" || url.searchParams.get("confirm") === "true";
    const resp = {
      code: 200,
      result: { id, status: confirmed ? "pending" : "draft", external_id: body.external_id ?? id },
    };
    ctx.state.opsRecords.set(id, { id, provider: "printful", kind: "print_order", idempotencyKey, payload: resp.result, createdAtMs: nowMs });
    saveIdem(resp);
    return { service: "printful", response: jsonResponse(resp, 200), responseSummary: { id } };
  }

  const pfGetMatch = /^\/ops\/printful\/orders\/([^/]+)$/.exec(path);
  if (pfGetMatch && req.method === "GET") {
    const id = decodeURIComponent(pfGetMatch[1]!);
    const rec = ctx.state.opsRecords.get(id);
    if (!rec || rec.provider !== "printful") {
      return { service: "printful", response: jsonResponse({ code: 404, result: "Order not found" }, 404) };
    }
    return { service: "printful", response: jsonResponse({ code: 200, result: rec.payload }, 200) };
  }

  if (path === "/ops/fourover/orders" && req.method === "POST") {
    const id = ctx.registry.nextId(ctx.state, "fo");
    const resp = { order_id: id, id, status: "queued" };
    ctx.state.opsRecords.set(id, { id, provider: "fourover", kind: "print_order", idempotencyKey, payload: resp, createdAtMs: nowMs });
    saveIdem(resp);
    return { service: "fourover", response: jsonResponse(resp, 200), responseSummary: { order_id: id } };
  }

  const foGetMatch = /^\/ops\/fourover\/orders\/([^/]+)$/.exec(path);
  if (foGetMatch && req.method === "GET") {
    const id = decodeURIComponent(foGetMatch[1]!);
    const rec = ctx.state.opsRecords.get(id);
    if (!rec || rec.provider !== "fourover") {
      return { service: "fourover", response: jsonResponse({ error: "order_not_found" }, 404) };
    }
    return { service: "fourover", response: jsonResponse(rec.payload, 200) };
  }

  if (path === "/ops/lob/v1/postcards" && req.method === "POST") {
    const id = ctx.registry.nextId(ctx.state, "psc");
    const resp = {
      id,
      object: "postcard",
      size: strField(body, "size", "4x6"),
      mail_type: strField(body, "mail_type", "usps_first_class"),
      use_type: strField(body, "use_type", "marketing"),
      carrier: "USPS",
      send_date: new Date(nowMs).toISOString(),
      expected_delivery_date: new Date(nowMs + 4 * 86_400_000).toISOString().slice(0, 10),
      url: `${ctx.baseUrl}/s3/sim-media/${id}.pdf`,
      tracking_events: [],
    };
    ctx.state.opsRecords.set(id, { id, provider: "lob", kind: "postcard", idempotencyKey, payload: resp, createdAtMs: nowMs });
    saveIdem(resp);
    return { service: "lob", response: jsonResponse(resp, 200), responseSummary: { id } };
  }

  const lobGetMatch = /^\/ops\/lob\/v1\/postcards\/([^/]+)$/.exec(path);
  if (lobGetMatch && req.method === "GET") {
    const id = decodeURIComponent(lobGetMatch[1]!);
    const rec = ctx.state.opsRecords.get(id);
    if (!rec || rec.provider !== "lob") {
      return { service: "lob", response: jsonResponse({ error: { message: "postcard not found", status_code: 404 } }, 404) };
    }
    return { service: "lob", response: jsonResponse(rec.payload, 200) };
  }

  if (path === "/ops/elevenlabs/v1/voices" && req.method === "GET") {
    return {
      service: "elevenlabs",
      response: jsonResponse({
        voices: [
          { voice_id: "21m00Tcm4TlvDq8ikWAM", name: "Rachel", category: "premade" },
          { voice_id: "EXAVITQu4vr4xnSDxMaL", name: "Bella", category: "premade" },
          { voice_id: "pNInz6obpgDQGcFmaJgB", name: "Adam", category: "premade" },
        ],
      }),
    };
  }

  if (/^\/ops\/elevenlabs\/v1\/text-to-speech\/[^/]+$/.test(path) && req.method === "POST") {
    const text = strField(body, "text", "audio");
    const reqId = ctx.registry.nextId(ctx.state, "el");
    const outputFormat = (url.searchParams.get("output_format") ?? strField(body, "output_format")).toLowerCase();
    const accept = (req.headers.get("accept") ?? "").toLowerCase();
    const wantsWav =
      outputFormat.startsWith("pcm") ||
      outputFormat.startsWith("wav") ||
      outputFormat.startsWith("ulaw") ||
      accept.includes("audio/wav") ||
      accept.includes("audio/wave");
    if (wantsWav) {
      const sampleRateMatch = /(\d{4,5})/.exec(outputFormat);
      const parsedRate = sampleRateMatch ? Number(sampleRateMatch[1]) : 16_000;
      const sampleRate = parsedRate >= 8_000 && parsedRate <= 48_000 ? parsedRate : 16_000;
      const wav = createWavFixture({
        durationMs: 200,
        sampleRate,
        transcriptTag: text.slice(0, 120),
      });
      return {
        service: "elevenlabs",
        response: new Response(new Uint8Array(wav), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "content-length": String(wav.byteLength),
            "request-id": reqId,
            "character-cost": String(text.length),
          },
        }),
        responseSummary: { bytes: wav.byteLength, format: "wav", characterCost: text.length },
      };
    }
    const syntheticMp3 = new Uint8Array(STUB_MP3_FRAME);
    return {
      service: "elevenlabs",
      response: new Response(syntheticMp3, {
        status: 200,
        headers: {
          "content-type": "audio/mpeg",
          "content-length": String(syntheticMp3.byteLength),
          "request-id": reqId,
          "character-cost": String(text.length),
        },
      }),
      responseSummary: { bytes: syntheticMp3.byteLength, format: "mp3", characterCost: text.length },
    };
  }

  if (path === "/ops/hedra/web-app/public/generations" && req.method === "POST") {
    const id = ctx.registry.nextId(ctx.state, "hedra");
    const assetUrl = storeStubMediaMp4(ctx, `${id}.mp4`);
    const resp = { id, status: "queued", asset_url: assetUrl };
    ctx.state.opsRecords.set(id, { id, provider: "hedra", kind: "video", idempotencyKey, payload: { ...resp, polls: 0 }, createdAtMs: nowMs });
    saveIdem(resp);
    return { service: "hedra", response: jsonResponse(resp, 200), responseSummary: { id } };
  }

  const hedraGetMatch = /^\/ops\/hedra\/web-app\/public\/generations\/([^/]+)(?:\/status)?$/.exec(path);
  if (hedraGetMatch && req.method === "GET") {
    const id = decodeURIComponent(hedraGetMatch[1]!);
    const rec = ctx.state.opsRecords.get(id);
    if (!rec || rec.provider !== "hedra") {
      return { service: "hedra", response: jsonResponse({ error: "generation_not_found" }, 404) };
    }
    const polls = (typeof rec.payload.polls === "number" ? rec.payload.polls : 0) + 1;
    rec.payload.polls = polls;
    const status = polls >= 2 ? "complete" : "processing";
    return {
      service: "hedra",
      response: jsonResponse({ id, url: rec.payload.asset_url, asset_url: rec.payload.asset_url, status }, 200),
    };
  }

  if (
    (path === "/ops/kling/v1/videos/text2video" || path === "/ops/kling/v1/videos/image2video") &&
    req.method === "POST"
  ) {
    const id = ctx.registry.nextId(ctx.state, "kling");
    const assetUrl = storeStubMediaMp4(ctx, `${id}.mp4`);
    const resp = { code: 0, message: "SUCCEED", data: { task_id: id, task_status: "submitted" } };
    ctx.state.opsRecords.set(id, { id, provider: "kling", kind: "video", idempotencyKey, payload: { ...resp, assetUrl }, createdAtMs: nowMs });
    saveIdem(resp);
    return { service: "kling", response: jsonResponse(resp, 200), responseSummary: { task_id: id } };
  }

  const klingGetMatch = /^\/ops\/kling\/v1\/videos\/(?:text2video|image2video)\/([^/]+)$/.exec(path);
  if (klingGetMatch && req.method === "GET") {
    const id = decodeURIComponent(klingGetMatch[1]!);
    const rec = ctx.state.opsRecords.get(id);
    if (!rec || rec.provider !== "kling") {
      return { service: "kling", response: jsonResponse({ code: 404, message: "task_not_found" }, 404) };
    }
    const assetUrl = typeof rec.payload.assetUrl === "string" ? rec.payload.assetUrl : `${ctx.baseUrl}/s3/sim-media/${id}.mp4`;
    return {
      service: "kling",
      response: jsonResponse({
        code: 0,
        message: "SUCCEED",
        data: {
          task_id: id,
          task_status: "succeed",
          task_result: { videos: [{ id, url: assetUrl, duration: "5" }] },
        },
      }),
    };
  }

  if (
    (path === "/ops/runway/v1/image_to_video" || path === "/ops/runway/v1/text_to_video") &&
    req.method === "POST"
  ) {
    const id = ctx.registry.nextId(ctx.state, "rwy");
    const assetUrl = storeStubMediaMp4(ctx, `${id}.mp4`);
    const resp = { id, status: "PENDING" };
    ctx.state.opsRecords.set(id, { id, provider: "runway", kind: "video", idempotencyKey, payload: { id, assetUrl, status: "SUCCEEDED" }, createdAtMs: nowMs });
    saveIdem(resp);
    return { service: "runway", response: jsonResponse(resp, 200), responseSummary: { id } };
  }

  const runwayGetMatch = /^\/ops\/runway\/v1\/tasks\/([^/]+)$/.exec(path);
  if (runwayGetMatch && req.method === "GET") {
    const id = decodeURIComponent(runwayGetMatch[1]!);
    const rec = ctx.state.opsRecords.get(id);
    if (!rec || rec.provider !== "runway") {
      return { service: "runway", response: jsonResponse({ error: "task_not_found" }, 404) };
    }
    return {
      service: "runway",
      response: jsonResponse({ id, status: "SUCCEEDED", output: [rec.payload.assetUrl] }, 200),
    };
  }

  if (
    (path === "/ops/heygen/v2/video/generate" || path === "/ops/heygen/v3/videos") &&
    req.method === "POST"
  ) {
    const id = ctx.registry.nextId(ctx.state, "hyg");
    const assetUrl = storeStubMediaMp4(ctx, `${id}.mp4`);
    const resp = { error: null, data: { video_id: id } };
    ctx.state.opsRecords.set(id, { id, provider: "heygen", kind: "video", idempotencyKey, payload: { id, assetUrl }, createdAtMs: nowMs });
    saveIdem(resp);
    return { service: "heygen", response: jsonResponse(resp, 200), responseSummary: { video_id: id } };
  }

  const heygenGetMatch = /^\/ops\/heygen\/v[23]\/videos\/([^/]+)$/.exec(path);
  if ((path === "/ops/heygen/v1/video_status.get" || heygenGetMatch) && req.method === "GET") {
    const id = heygenGetMatch ? decodeURIComponent(heygenGetMatch[1]!) : (url.searchParams.get("video_id") ?? "");
    const rec = ctx.state.opsRecords.get(id);
    if (!rec || rec.provider !== "heygen") {
      return { service: "heygen", response: jsonResponse({ error: { code: "not_found", message: "Video not found" } }, 404) };
    }
    return {
      service: "heygen",
      response: jsonResponse({ error: null, data: { id, status: "completed", video_url: rec.payload.assetUrl, duration: 5 } }, 200),
    };
  }

  if (path === "/ops/tremendous/api/v2/orders" && req.method === "POST") {
    const reqExternalId = typeof body.external_id === "string" && body.external_id.trim() ? body.external_id.trim() : undefined;
    if (reqExternalId) {
      const existingOrder = [...ctx.state.opsRecords.values()].find(
        (rec) => rec.provider === "tremendous" && rec.kind === "payout" && rec.payload.external_id === reqExternalId,
      );
      if (existingOrder) {
        const replayResp = { order: existingOrder.payload };
        return {
          service: "tremendous",
          response: jsonResponse(replayResp, 200, { "idempotent-replayed": "true" }),
          responseSummary: { id: existingOrder.id, deduplicatedByExternalId: true },
        };
      }
    }
    const rewardObj =
      body.reward && typeof body.reward === "object" && !Array.isArray(body.reward)
        ? (body.reward as Record<string, unknown>)
        : {};
    const valueObj =
      rewardObj.value && typeof rewardObj.value === "object" && !Array.isArray(rewardObj.value)
        ? (rewardObj.value as Record<string, unknown>)
        : {};
    const denominationUsd = Number(valueObj.denomination ?? body.amount_usd ?? 0) || 0;
    const currencyCode = strField(valueObj, "currency_code", "USD");
    const amountCents = denominationUsd > 0 ? Math.round(denominationUsd * 100) : numField(body, "amount_cents", 2500);
    if (amountCents > ctx.state.tremendousBalanceCents) {
      return {
        service: "tremendous",
        response: jsonResponse(
          {
            errors: {
              message: "Insufficient funding source balance",
              balance_cents: ctx.state.tremendousBalanceCents,
              requested_cents: amountCents,
            },
          },
          402,
        ),
        responseSummary: { error: "insufficient_balance" },
      };
    }
    const id = ctx.registry.nextId(ctx.state, "trm");
    const rewardId = ctx.registry.nextId(ctx.state, "trm_rwd");
    const forceFail = body.force_fail === true;
    const orderStatus = forceFail ? "FAILED" : "EXECUTED";
    if (!forceFail) {
      ctx.state.tremendousBalanceCents -= amountCents;
    }
    const rewardPayload = {
      id: rewardId,
      order_id: id,
      external_id: reqExternalId ?? id,
      created_at: new Date(nowMs).toISOString(),
      value: {
        denomination: Number((amountCents / 100).toFixed(2)),
        currency_code: currencyCode,
      },
      delivery: rewardObj.delivery ?? { method: "EMAIL", status: forceFail ? "FAILED" : "SUCCEEDED" },
      recipient: rewardObj.recipient ?? {},
      status: orderStatus,
    };
    const orderPayload = {
      id,
      external_id: reqExternalId ?? id,
      status: orderStatus,
      amount_cents: amountCents,
      rewards: [rewardPayload],
    };
    const resp = { order: orderPayload };
    ctx.state.opsRecords.set(id, {
      id,
      provider: "tremendous",
      kind: "payout",
      idempotencyKey,
      payload: orderPayload,
      createdAtMs: nowMs,
    });
    ctx.state.opsRecords.set(rewardId, {
      id: rewardId,
      provider: "tremendous",
      kind: "reward",
      idempotencyKey,
      payload: rewardPayload,
      createdAtMs: nowMs,
    });
    saveIdem(resp);
    const eventName = forceFail ? "REWARDS.DELIVERY.FAILED" : "REWARDS.DELIVERY.SUCCEEDED";
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "tremendous", eventName, {
      event: eventName,
      uuid: ctx.registry.nextId(ctx.state, "trm_evt"),
      created_utc: new Date(nowMs).toISOString(),
      payload: {
        resource: {
          id: rewardId,
          type: "rewards",
        },
        meta: {},
        order_id: id,
        external_id: orderPayload.external_id,
        status: orderStatus,
      },
    });
    return {
      service: "tremendous",
      response: jsonResponse(resp, 200),
      responseSummary: { id, rewardId, status: orderStatus },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  const trmCancelMatch = /^\/ops\/tremendous\/api\/v2\/orders\/([^/]+)\/cancel$/.exec(path);
  if (trmCancelMatch && req.method === "POST") {
    const id = decodeURIComponent(trmCancelMatch[1]!);
    const rec = ctx.state.opsRecords.get(id);
    if (!rec || rec.provider !== "tremendous" || rec.kind !== "payout") {
      return { service: "tremendous", response: jsonResponse({ errors: { message: "Order not found" } }, 404) };
    }
    const priorStatus = String(rec.payload.status ?? "EXECUTED");
    const amountCents = Number(rec.payload.amount_cents ?? 0) || 0;
    if (priorStatus !== "CANCELLED" && priorStatus !== "FAILED" && amountCents > 0) {
      ctx.state.tremendousBalanceCents += amountCents;
    }
    rec.payload.status = "CANCELLED";
    rec.payload.cancelled_at = new Date(nowMs).toISOString();
    rec.payload.balance_remaining_cents = ctx.state.tremendousBalanceCents;
    const rewardsArr = Array.isArray(rec.payload.rewards) ? (rec.payload.rewards as Array<Record<string, unknown>>) : [];
    const primaryRewardId = typeof rewardsArr[0]?.id === "string" ? rewardsArr[0]!.id : id;
    if (rewardsArr[0]) {
      rewardsArr[0]!.status = "CANCELLED";
    }
    const rewardRec = ctx.state.opsRecords.get(primaryRewardId);
    if (rewardRec && rewardRec.provider === "tremendous") {
      rewardRec.payload.status = "CANCELLED";
    }
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "tremendous", "REWARDS.DELIVERY.FAILED", {
      event: "REWARDS.DELIVERY.FAILED",
      uuid: ctx.registry.nextId(ctx.state, "trm_evt"),
      created_utc: new Date(nowMs).toISOString(),
      payload: {
        resource: { id: primaryRewardId, type: "rewards" },
        meta: {},
        order_id: id,
        external_id: rec.payload.external_id ?? id,
        reason: "order_cancelled",
      },
    });
    return {
      service: "tremendous",
      response: jsonResponse({ order: rec.payload }, 200),
      responseSummary: { id, status: "CANCELLED" },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  if (path === "/ops/tremendous/api/v2/funding_sources" && req.method === "GET") {
    return {
      service: "tremendous",
      response: jsonResponse({
        funding_sources: [
          {
            id: "BALANCE",
            method: "balance",
            meta: { available_cents: ctx.state.tremendousBalanceCents },
          },
        ],
      }),
    };
  }

  if (path === "/ops/tremendous/api/v2/orders" && req.method === "GET") {
    const externalId = url.searchParams.get("external_id");
    const orders = [...ctx.state.opsRecords.values()]
      .filter((rec) => rec.provider === "tremendous" && rec.kind === "payout" && (externalId === null || rec.payload.external_id === externalId))
      .map((rec) => rec.payload);
    return { service: "tremendous", response: jsonResponse({ orders }, 200) };
  }

  const trmRewardGetMatch = /^\/ops\/tremendous\/api\/v2\/rewards\/([^/]+)$/.exec(path);
  if (trmRewardGetMatch && req.method === "GET") {
    const rewardId = decodeURIComponent(trmRewardGetMatch[1]!);
    const rec = ctx.state.opsRecords.get(rewardId);
    if (!rec || rec.provider !== "tremendous") {
      return { service: "tremendous", response: jsonResponse({ errors: { message: "Reward not found" } }, 404) };
    }
    if (rec.kind === "reward") {
      return { service: "tremendous", response: jsonResponse({ reward: rec.payload }, 200) };
    }
    const rewardsArr = Array.isArray(rec.payload.rewards) ? (rec.payload.rewards as Array<Record<string, unknown>>) : [];
    if (rewardsArr[0]) {
      return { service: "tremendous", response: jsonResponse({ reward: rewardsArr[0] }, 200) };
    }
    return { service: "tremendous", response: jsonResponse({ errors: { message: "Reward not found" } }, 404) };
  }

  const trmGetMatch = /^\/ops\/tremendous\/api\/v2\/orders\/([^/]+)$/.exec(path);
  if (trmGetMatch && req.method === "GET") {
    const id = decodeURIComponent(trmGetMatch[1]!);
    const rec = ctx.state.opsRecords.get(id);
    if (!rec || rec.provider !== "tremendous" || rec.kind !== "payout") {
      return { service: "tremendous", response: jsonResponse({ errors: { message: "Order not found" } }, 404) };
    }
    return { service: "tremendous", response: jsonResponse({ order: rec.payload }, 200) };
  }

  return null;
}
