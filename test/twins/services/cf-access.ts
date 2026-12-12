import { SimClock, type Clock } from "../../../packages/core/src/clock.ts";
import {
  createTwinServer,
  jsonResponse,
  NamespaceStore,
  type FaultRule,
  type TrafficRecorder,
  type TwinServer,
} from "../runtime.ts";

interface RsaKeyEntry {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JsonWebKey & { kid: string; alg: "RS256"; use: "sig" };
  certPem: string;
}

export interface CfAccessMintOptions {
  email: string;
  aud?: string | string[];
  iss?: string;
  /** Expiry in unix seconds (default: clock.now()/1000 + 3600). */
  expSec?: number;
  /** Issued-at in unix seconds (default: clock.now()/1000). */
  iatSec?: number;
  /** Optional not-before in unix seconds. */
  nbfSec?: number;
  /** Authentication Methods References (e.g. ["mfa", "pwd"] for 2FA). */
  amr?: string[];
  /** Specific kid to sign with (default: active key). */
  kid?: string;
}

export interface CfAccessTwinOptions {
  team?: string;
  aud?: string;
  clock?: Clock;
  traffic?: TrafficRecorder;
}

export interface CfAccessTwin {
  readonly server: TwinServer;
  readonly team: string;
  readonly issuer: string;
  readonly aud: string;
  readonly certsUrl: string;
  fault(rule: FaultRule): void;
  clearFaults(): void;
  /** Current active signing key id. */
  activeKid(): string;
  /** Mint a valid RS256 Cloudflare Access JWT signed by an active key served at `/cdn-cgi/access/certs`. */
  mintJwt(opts: CfAccessMintOptions): Promise<string>;
  /** Forge a JWT signed by an untrusted RSA key (not published in JWKS) or with an invalid signature. */
  forgeJwt(opts: CfAccessMintOptions & { tamperSignature?: boolean }): Promise<string>;
  /** Rotate to a fresh RS256 keypair; optionally drop previous keys from the JWKS endpoint. */
  rotateKey(keepPrevious?: boolean): Promise<string>;
  reset(): Promise<void>;
  stop(): Promise<void>;
}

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

async function generateRsaKeyEntry(kid: string, domain: string, serialNum: number, nowMs: number): Promise<RsaKeyEntry> {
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

async function signRs256Jwt(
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

export async function createCfAccessTwin(opts: CfAccessTwinOptions = {}): Promise<CfAccessTwin> {
  const clock = opts.clock ?? new SimClock();
  const teamRaw = (opts.team ?? "twin-team").trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "").toLowerCase();
  const domain = teamRaw.includes(".") ? teamRaw : `${teamRaw}.cloudflareaccess.com`;
  const issuer = `https://${domain}`;
  const aud = opts.aud ?? "twin-observatory-aud-tag";

  let keySeq = 1;
  const initialKey = await generateRsaKeyEntry(`twin-cf-key-${keySeq++}`, domain, keySeq, clock.now());
  const rogueKey = await generateRsaKeyEntry("twin-rogue-key", domain, 9999, clock.now());

  interface CfAccessState {
    keys: Map<string, RsaKeyEntry>;
    currentKey: RsaKeyEntry;
  }

  const store = new NamespaceStore<CfAccessState>(() => ({
    keys: new Map([[initialKey.kid, initialKey]]),
    currentKey: initialKey,
  }));

  let server!: TwinServer;
  server = await createTwinServer({
    service: "cf-access",
    clock,
    traffic: opts.traffic,
    onReset: (ns) => store.reset(ns),
    listNamespaces: () => store.namespaces(),
    getState: (ns) => {
      const st = store.get(ns);
      return {
        service: "cf-access",
        namespace: ns ?? "default",
        recordedRequests: server.records().length,
        armedFaults: server.faults.list().length,
        team: domain,
        aud,
        activeKid: st.currentKey.kid,
        keyCount: st.keys.size,
        kids: [...st.keys.keys()],
      };
    },
    handler: async ({ req, url, namespace }) => {
      const st = store.get(namespace);
      if (req.method === "GET" && url.pathname === "/cdn-cgi/access/certs") {
        return jsonResponse({
          keys: [...st.keys.values()].map((k) => k.publicJwk),
          public_cert: { kid: st.currentKey.kid, cert: st.currentKey.certPem },
          public_certs: [...st.keys.values()].map((k) => ({ kid: k.kid, cert: k.certPem })),
        });
      }
      return jsonResponse({ error: `Unknown CF Access path: ${url.pathname}` }, 404);
    },
  });

  const buildClaims = (mintOpts: CfAccessMintOptions): Record<string, unknown> => {
    const nowSec = Math.floor(clock.now() / 1000);
    return {
      aud: mintOpts.aud ?? [aud],
      email: mintOpts.email,
      sub: `user:${mintOpts.email}`,
      identity_nonce: `nonce_${nowSec}`,
      country: "US",
      iss: mintOpts.iss ?? issuer,
      iat: mintOpts.iatSec ?? nowSec,
      exp: mintOpts.expSec ?? nowSec + 3600,
      ...(mintOpts.nbfSec !== undefined ? { nbf: mintOpts.nbfSec } : {}),
      amr: mintOpts.amr ?? ["mfa", "pwd"],
      type: "app",
    };
  };

  return {
    server,
    team: domain,
    issuer,
    aud,
    certsUrl: `${server.origin}/cdn-cgi/access/certs`,
    fault: (rule) => server.fault(rule),
    clearFaults: () => server.clearFaults(),
    activeKid: () => store.defaultState.currentKey.kid,
    async mintJwt(mintOpts) {
      const st = store.defaultState;
      const entry = mintOpts.kid ? st.keys.get(mintOpts.kid) : st.currentKey;
      if (!entry) throw new Error(`Unknown CF Access kid: ${mintOpts.kid}`);
      return signRs256Jwt(entry.privateKey, entry.kid, buildClaims(mintOpts), false);
    },
    async forgeJwt(mintOpts) {
      const st = store.defaultState;
      const targetKid = mintOpts.kid ?? st.currentKey.kid;
      if (mintOpts.tamperSignature) {
        return signRs256Jwt(st.currentKey.privateKey, targetKid, buildClaims(mintOpts), true);
      }
      return signRs256Jwt(rogueKey.privateKey, targetKid, buildClaims(mintOpts), false);
    },
    async rotateKey(keepPrevious = true) {
      const st = store.defaultState;
      const next = await generateRsaKeyEntry(`twin-cf-key-${keySeq++}`, domain, keySeq, clock.now());
      if (!keepPrevious) st.keys.clear();
      st.keys.set(next.kid, next);
      st.currentKey = next;
      return next.kid;
    },
    async reset() {
      server.clearFaults();
      server.clearTraffic();
      store.reset();
    },
    stop: () => server.stop(),
  };
}
