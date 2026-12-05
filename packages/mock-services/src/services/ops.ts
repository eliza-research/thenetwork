import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { createWavFixture } from "../../../../tools/vibestack/vibestack/emulate/fixtures.ts";
import { jsonResponse, numField, sha256Hex, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { RentAHumanBountyRecord } from "../state.ts";
import { dispatchRentAHumanWebhook, syncRentAHumanBountyState } from "./rentahuman.ts";
import { handleEventsRequest } from "./events.ts";

const TRANSPARENT_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const b64url = (input: Uint8Array | string): string =>
  Buffer.from(typeof input === "string" ? Buffer.from(input, "utf8") : input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");

function derLen(len: number): Uint8Array {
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
  const len = derLen(content.byteLength);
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

function derSeq(...items: Uint8Array[]): Uint8Array {
  return derTag(0x30, derConcat(...items));
}

function derInt(bytes: Uint8Array): Uint8Array {
  const needsPad = bytes.byteLength === 0 || (bytes[0]! & 0x80) !== 0;
  return derTag(0x02, needsPad ? derConcat(Uint8Array.from([0x00]), bytes) : bytes);
}

function derUtc(date: Date): Uint8Array {
  const pad = (n: number) => String(n).padStart(2, "0");
  const s =
    `${String(date.getUTCFullYear()).slice(-2)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, new TextEncoder().encode(s));
}

function buildSelfSignedPem(publicKey: KeyObject, privateKey: KeyObject, cn: string): string {
  const spkiDer = new Uint8Array(publicKey.export({ type: "spki", format: "der" }) as Buffer);
  const sha256WithRsa = derSeq(
    derTag(0x06, Uint8Array.from([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b])),
    derTag(0x05, new Uint8Array(0)),
  );
  const version = derTag(0xa0, derInt(Uint8Array.from([0x02])));
  const serial = derInt(Uint8Array.from([0x01]));
  const name = derSeq(
    derTag(0x31, derSeq(derTag(0x06, Uint8Array.from([0x55, 0x04, 0x03])), derTag(0x0c, new TextEncoder().encode(cn)))),
  );
  const validity = derSeq(derUtc(new Date(Date.UTC(2025, 0, 1))), derUtc(new Date(Date.UTC(2035, 0, 1))));
  const tbs = derSeq(version, serial, sha256WithRsa, name, validity, name, spkiDer);
  const signer = createSign("RSA-SHA256");
  signer.update(tbs);
  const sig = new Uint8Array(signer.sign(privateKey));
  const certDer = derSeq(tbs, sha256WithRsa, derTag(0x03, derConcat(Uint8Array.from([0x00]), sig)));
  const lines = Buffer.from(certDer).toString("base64").match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`;
}

interface CfAccessKeyBundle {
  kid: string;
  privateKey: KeyObject;
  publicJwk: Record<string, unknown>;
  certPem: string;
}

let cachedCfAccessKey: CfAccessKeyBundle | undefined;

function getCfAccessKey(): CfAccessKeyBundle {
  if (!cachedCfAccessKey) {
    const kid = "twin-cf-access-kid-1";
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
    const certPem = buildSelfSignedPem(publicKey, privateKey, "twin-team.cloudflareaccess.com");
    cachedCfAccessKey = {
      kid,
      privateKey,
      publicJwk: {
        kid,
        kty: jwk.kty ?? "RSA",
        alg: "RS256",
        use: "sig",
        e: jwk.e,
        n: jwk.n,
      },
      certPem,
    };
  }
  return cachedCfAccessKey;
}

function mintCfAccessJwt(claims: Record<string, unknown>): string {
  const key = getCfAccessKey();
  const headerPart = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: key.kid }));
  const payloadPart = b64url(JSON.stringify(claims));
  const input = `${headerPart}.${payloadPart}`;
  const signer = createSign("RSA-SHA256");
  signer.update(input);
  const sig = signer.sign(key.privateKey);
  return `${input}.${b64url(sig)}`;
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

export async function handleOpsRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const nowMs = ctx.registry.clock.now();

  if (path === "/cf-access/cdn-cgi/access/certs" && req.method === "GET") {
    const key = getCfAccessKey();
    return {
      service: "cf_access",
      response: jsonResponse({
        keys: [key.publicJwk],
        public_cert: { kid: key.kid, cert: key.certPem },
        public_certs: [{ kid: key.kid, cert: key.certPem }],
      }),
      responseSummary: { keyCount: 1 },
    };
  }

  if (path === "/cf-access/__control/mint" && req.method === "POST") {
    const rawText = await req.text();
    const body = parseBodyText(rawText, req.headers.get("content-type") ?? "");
    const nowSec = Math.floor(nowMs / 1000);
    const email = strField(body, "email", "staff@ntwrk.party");
    const aud = Array.isArray(body.aud) ? body.aud : [strField(body, "aud", "twin-observatory-aud-tag")];
    const iss = strField(body, "iss", "https://twin-team.cloudflareaccess.com");
    const iat = typeof body.iatSec === "number" ? body.iatSec : nowSec;
    const exp = typeof body.expSec === "number" ? body.expSec : nowSec + 3600;
    const amr = Array.isArray(body.amr) ? body.amr : ["mfa", "pwd"];
    const jwt = mintCfAccessJwt({ aud, email, iss, iat, exp, amr, type: "app" });
    return {
      service: "cf_access",
      response: jsonResponse({ ok: true, jwt, kid: getCfAccessKey().kid }),
      responseSummary: { minted: true },
    };
  }

  if (path === "/telemetry/sink" && req.method === "POST") {
    const rawText = await req.text();
    const body = parseBodyText(rawText, req.headers.get("content-type") ?? "");
    return {
      service: "telemetry",
      response: jsonResponse({ ok: true, receivedAtMs: nowMs }),
      requestSummary: { event: strField(body, "event", "unknown") },
    };
  }

  const tileMatch = /^\/tiles\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(path);
  if (tileMatch && (req.method === "GET" || req.method === "HEAD")) {
    return {
      service: "osm_tiles",
      response: new Response(req.method === "HEAD" ? null : new Uint8Array(TRANSPARENT_1X1_PNG), {
        status: 200,
        headers: {
          "content-type": "image/png",
          "content-length": String(TRANSPARENT_1X1_PNG.byteLength),
          "cache-control": "public, max-age=86400",
          "access-control-allow-origin": "*",
        },
      }),
      requestSummary: { z: Number(tileMatch[1]), x: Number(tileMatch[2]), y: Number(tileMatch[3]) },
    };
  }

  if (path === "/turnstile/v0/api.js" && req.method === "GET") {
    const widgetScript =
      "(function(){var s=0;window.turnstile={render:function(el,o){var id='mock-ts-'+(++s);setTimeout(function(){if(o&&typeof o.callback==='function')o.callback('mock-turnstile-token-'+s);},0);return id;},remove:function(){}};})();";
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
    if (singleUse && ctx.state.turnstileUsedTokens.has(replayKey)) {
      return {
        service: "turnstile",
        response: jsonResponse({ success: false, "error-codes": ["timeout-or-duplicate"] }, 200),
        requestSummary: { hasSecret: true, hasToken: true },
        responseSummary: { success: false, errorCode: "timeout-or-duplicate" },
      };
    }
    if (singleUse) {
      ctx.state.turnstileUsedTokens.add(replayKey);
    }

    // Real Turnstile returns the site's configured hostname and never echoes untrusted client-supplied hostname.
    const hostname = configuredSite?.hostname ?? "ntwrk.party";
    const body = {
      success: true,
      challenge_ts: new Date(nowMs).toISOString(),
      hostname,
      "error-codes": [],
    };
    return {
      service: "turnstile",
      response: jsonResponse(body, 200),
      requestSummary: { hasSecret: true, hasToken: true },
      responseSummary: { success: true, hostname },
    };
  }

  if (!path.startsWith("/ops/")) return null;

  // Delegate Luma v1 calendar/events endpoints to handleEventsRequest while preserving /ops/luma/public/v1/event/*
  if (path.startsWith("/ops/luma/v1/")) {
    const delegatedUrl = new URL(url.toString());
    delegatedUrl.pathname = `/events/luma${path.slice("/ops/luma".length)}`;
    const delegated = await handleEventsRequest(ctx, req, delegatedUrl);
    if (delegated) return delegated;
  }

  const isStripe = path.startsWith("/ops/stripe/");
  const isLuma = path.startsWith("/ops/luma/");
  const serviceName = isStripe ? "stripe" : isLuma ? "luma" : "ops";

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
    const rec = {
      api_id: id,
      id,
      name: strField(body, "name", "Community Gathering"),
      start_at: strField(body, "start_at", new Date(nowMs + 86_400_000).toISOString()),
      end_at: strField(body, "end_at", new Date(nowMs + 93_600_000).toISOString()),
      url: `https://lu.ma/${id}`,
    };
    ctx.state.opsRecords.set(id, { id, provider: "luma", kind: "event", idempotencyKey, payload: rec, createdAtMs: nowMs });
    saveIdem(rec);
    return { service: "luma", response: jsonResponse(rec, 200), responseSummary: { api_id: id } };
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
    const approvalStatus = strField(body, "approval_status", "approved");
    const webhookPayload = {
      type: "guest.registered",
      data: {
        api_id: ctx.registry.nextId(ctx.state, "gst"),
        event_api_id: eventId,
        user_email: guestEmail,
        user_name: guestName,
        approval_status: approvalStatus,
        registered_at: new Date(nowMs).toISOString(),
      },
    };
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "luma", "guest.registered", webhookPayload);
    return {
      service: "luma",
      response: jsonResponse({ ok: true, deliveries: deliveries.length, data: webhookPayload.data }, 200),
      webhookTriggered: deliveries.map((d) => d.deliveryId),
    };
  }

  if (path === "/ops/rentahuman/api/mcp" && req.method === "POST") {
    const rpcId = body.id ?? ctx.registry.nextId(ctx.state, "rpc");
    const method = strField(body, "method", "tools/call");
    const params = (body.params as Record<string, unknown> | undefined) ?? {};
    const toolName = strField(params, "name", "create_bounty");
    const args = (params.arguments as Record<string, unknown> | undefined) ?? {};

    if (method === "tools/list") {
      return {
        service: "rentahuman",
        response: jsonResponse({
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
        }),
      };
    }

    const forceRpcError = args.force_error === true || strField(args, "title").includes("[rpc_error]");
    if (forceRpcError) {
      return {
        service: "rentahuman",
        response: jsonResponse({
          jsonrpc: "2.0",
          id: rpcId,
          error: { code: -32001, message: "RentAHuman tool execution rejected" },
        }),
        responseSummary: { rpcError: -32001 },
      };
    }

    if (toolName === "get_bounty") {
      const targetId = strField(args, "bounty_id");
      const bounty = ctx.state.rentahumanBounties.get(targetId);
      if (!bounty) {
        return {
          service: "rentahuman",
          response: jsonResponse({
            jsonrpc: "2.0",
            id: rpcId,
            error: { code: -32004, message: `Bounty ${targetId} not found` },
          }),
        };
      }
      return {
        service: "rentahuman",
        response: jsonResponse({ jsonrpc: "2.0", id: rpcId, result: { bounty_id: bounty.bountyId, ...bounty } }),
      };
    }

    if (toolName === "list_bounties") {
      const bounties = [...ctx.state.rentahumanBounties.values()];
      return {
        service: "rentahuman",
        response: jsonResponse({ jsonrpc: "2.0", id: rpcId, result: { bounties } }),
      };
    }

    if (toolName === "claim_bounty" || toolName === "submit_proof" || toolName === "approve_proof") {
      const targetId = strField(args, "bounty_id");
      const bounty = ctx.state.rentahumanBounties.get(targetId);
      if (!bounty) {
        return {
          service: "rentahuman",
          response: jsonResponse({
            jsonrpc: "2.0",
            id: rpcId,
            error: { code: -32004, message: `Bounty ${targetId} not found` },
          }),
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
        response: jsonResponse({
          jsonrpc: "2.0",
          id: rpcId,
          result: { bounty_id: bounty.bountyId, tool: toolName, status: bounty.status, worker_id: bounty.workerId, proof_url: bounty.proofUrl },
        }),
        responseSummary: { bounty_id: bounty.bountyId, status: bounty.status },
        ...(deliveries.length ? { webhookTriggered: deliveries } : {}),
      };
    }

    if (args.dryRun === true) {
      const pay = args.pay && typeof args.pay === "object" && !Array.isArray(args.pay)
        ? (args.pay as Record<string, unknown>)
        : {};
      const payAmount = typeof pay.amount === "number" && Number.isInteger(pay.amount) ? pay.amount : 0;
      const location = args.location && typeof args.location === "object" && !Array.isArray(args.location)
        ? (args.location as Record<string, unknown>)
        : {};
      const proof = args.proof && typeof args.proof === "object" && !Array.isArray(args.proof)
        ? (args.proof as Record<string, unknown>)
        : {};
      const proofTypes = Array.isArray(proof.types) ? proof.types : [];
      if (
        method !== "tools/call" ||
        toolName !== "create_bounty" ||
        "confirm" in args ||
        payAmount <= 0 ||
        pay.type !== "fixed" ||
        typeof pay.estimatedHours !== "number" ||
        !location.city ||
        !location.country ||
        location.isRemoteAllowed !== false ||
        !proof.criteria ||
        !proofTypes.some((t) => t === "photo" || t === "video" || t === "link")
      ) {
        return {
          service: "rentahuman",
          response: jsonResponse({ error: "invalid preview arguments" }, 400),
          responseSummary: { invalidPreview: true },
        };
      }
      const totalAmount = payAmount + Math.round(payAmount * 0.18);
      return {
        service: "rentahuman",
        response: jsonResponse({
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
        }),
        responseSummary: { dryRun: true, totalAmount },
      };
    }

    const bountyId = ctx.registry.nextId(ctx.state, "rah");
    const totalEscrowUsd = numField(args, "total_escrow_usd", 0);
    const explicitCents = numField(args, "budget_cents", 0) || numField(args, "budgetCents", 0);
    const budgetCents = Math.max(
      0,
      explicitCents > 0
        ? Math.round(explicitCents)
        : totalEscrowUsd > 0
          ? Math.round(totalEscrowUsd * 100)
          : 5000,
    );
    const bounty: RentAHumanBountyRecord = {
      bountyId,
      title: strField(args, "title", "Field Task"),
      brief: strField(args, "description") || strField(args, "brief"),
      city: strField(args, "city", "nyc"),
      neighborhood: strField(args, "neighborhood", "West Village"),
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
        method,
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
      response: jsonResponse(resp, 200),
      responseSummary: { bounty_id: bountyId },
      ...(deliveries.length ? { webhookTriggered: deliveries } : {}),
    };
  }

  if (path === "/ops/printful/orders" && req.method === "POST") {
    const id = ctx.registry.nextId(ctx.state, "pf");
    const resp = { code: 200, result: { id, status: "draft", external_id: body.external_id ?? id } };
    ctx.state.opsRecords.set(id, { id, provider: "printful", kind: "print_order", idempotencyKey, payload: resp.result, createdAtMs: nowMs });
    saveIdem(resp);
    return { service: "ops", response: jsonResponse(resp, 200), responseSummary: { id } };
  }

  const pfGetMatch = /^\/ops\/printful\/orders\/([^/]+)$/.exec(path);
  if (pfGetMatch && req.method === "GET") {
    const id = decodeURIComponent(pfGetMatch[1]!);
    const rec = ctx.state.opsRecords.get(id);
    if (!rec || rec.provider !== "printful") {
      return { service: "ops", response: jsonResponse({ code: 404, result: "Order not found" }, 404) };
    }
    return { service: "ops", response: jsonResponse({ code: 200, result: rec.payload }, 200) };
  }

  if (path === "/ops/fourover/orders" && req.method === "POST") {
    const id = ctx.registry.nextId(ctx.state, "fo");
    const resp = { order_id: id, id, status: "queued" };
    ctx.state.opsRecords.set(id, { id, provider: "fourover", kind: "print_order", idempotencyKey, payload: resp, createdAtMs: nowMs });
    saveIdem(resp);
    return { service: "ops", response: jsonResponse(resp, 200), responseSummary: { order_id: id } };
  }

  const foGetMatch = /^\/ops\/fourover\/orders\/([^/]+)$/.exec(path);
  if (foGetMatch && req.method === "GET") {
    const id = decodeURIComponent(foGetMatch[1]!);
    const rec = ctx.state.opsRecords.get(id);
    if (!rec || rec.provider !== "fourover") {
      return { service: "ops", response: jsonResponse({ error: "order_not_found" }, 404) };
    }
    return { service: "ops", response: jsonResponse(rec.payload, 200) };
  }

  if (path === "/ops/lob/v1/postcards" && req.method === "POST") {
    const id = ctx.registry.nextId(ctx.state, "psc");
    const resp = { id, object: "postcard", expected_delivery_date: new Date(nowMs + 4 * 86_400_000).toISOString().slice(0, 10) };
    ctx.state.opsRecords.set(id, { id, provider: "lob", kind: "postcard", idempotencyKey, payload: resp, createdAtMs: nowMs });
    saveIdem(resp);
    return { service: "ops", response: jsonResponse(resp, 200), responseSummary: { id } };
  }

  const lobGetMatch = /^\/ops\/lob\/v1\/postcards\/([^/]+)$/.exec(path);
  if (lobGetMatch && req.method === "GET") {
    const id = decodeURIComponent(lobGetMatch[1]!);
    const rec = ctx.state.opsRecords.get(id);
    if (!rec || rec.provider !== "lob") {
      return { service: "ops", response: jsonResponse({ error: { message: "postcard not found", status_code: 404 } }, 404) };
    }
    return { service: "ops", response: jsonResponse(rec.payload, 200) };
  }

  if (path === "/ops/elevenlabs/v1/voices" && req.method === "GET") {
    return {
      service: "ops",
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
        service: "ops",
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
    const syntheticMp3 = Buffer.from(`ID3\x03\x00\x00\x00\x00\x00\x00MOCK_AUDIO:${text.slice(0, 64)}`);
    return {
      service: "ops",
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
    const resp = { id, status: "queued", asset_url: `${ctx.baseUrl}/s3/sim-media/${id}.mp4` };
    ctx.state.opsRecords.set(id, { id, provider: "hedra", kind: "video", idempotencyKey, payload: resp, createdAtMs: nowMs });
    saveIdem(resp);
    return { service: "ops", response: jsonResponse(resp, 200), responseSummary: { id } };
  }

  const hedraGetMatch = /^\/ops\/hedra\/web-app\/public\/generations\/([^/]+)$/.exec(path);
  if (hedraGetMatch && req.method === "GET") {
    const id = decodeURIComponent(hedraGetMatch[1]!);
    const rec = ctx.state.opsRecords.get(id);
    if (!rec || rec.provider !== "hedra") {
      return { service: "ops", response: jsonResponse({ error: "generation_not_found" }, 404) };
    }
    return { service: "ops", response: jsonResponse({ ...rec.payload, status: "complete" }, 200) };
  }

  if (path === "/ops/kling/v1/videos/text2video" && req.method === "POST") {
    const id = ctx.registry.nextId(ctx.state, "kling");
    const resp = { code: 0, message: "SUCCEED", data: { task_id: id, task_status: "submitted" } };
    ctx.state.opsRecords.set(id, { id, provider: "kling", kind: "video", idempotencyKey, payload: resp, createdAtMs: nowMs });
    saveIdem(resp);
    return { service: "ops", response: jsonResponse(resp, 200), responseSummary: { task_id: id } };
  }

  const klingGetMatch = /^\/ops\/kling\/v1\/videos\/text2video\/([^/]+)$/.exec(path);
  if (klingGetMatch && req.method === "GET") {
    const id = decodeURIComponent(klingGetMatch[1]!);
    const rec = ctx.state.opsRecords.get(id);
    if (!rec || rec.provider !== "kling") {
      return { service: "ops", response: jsonResponse({ code: 404, message: "task_not_found" }, 404) };
    }
    return {
      service: "ops",
      response: jsonResponse({
        code: 0,
        message: "SUCCEED",
        data: {
          task_id: id,
          task_status: "succeed",
          task_result: { videos: [{ id, url: `${ctx.baseUrl}/s3/sim-media/${id}.mp4`, duration: "5" }] },
        },
      }),
    };
  }

  if (path === "/ops/tremendous/api/v2/orders" && req.method === "POST") {
    const id = ctx.registry.nextId(ctx.state, "trm");
    const resp = { order: { id, external_id: body.external_id ?? id, status: "EXECUTED" } };
    ctx.state.opsRecords.set(id, { id, provider: "tremendous", kind: "payout", idempotencyKey, payload: resp.order, createdAtMs: nowMs });
    saveIdem(resp);
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "tremendous", "REWARDS.DELIVERED", {
      event: "REWARDS.DELIVERED",
      uuid: ctx.registry.nextId(ctx.state, "trm_evt"),
      created_utc: new Date(nowMs).toISOString(),
      payload: {
        resource: {
          id,
          type: "rewards",
        },
        order_id: id,
        external_id: resp.order.external_id,
      },
    });
    return {
      service: "ops",
      response: jsonResponse(resp, 200),
      responseSummary: { id },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  const trmGetMatch = /^\/ops\/tremendous\/api\/v2\/orders\/([^/]+)$/.exec(path);
  if (trmGetMatch && req.method === "GET") {
    const id = decodeURIComponent(trmGetMatch[1]!);
    const rec = ctx.state.opsRecords.get(id);
    if (!rec || rec.provider !== "tremendous") {
      return { service: "ops", response: jsonResponse({ errors: { message: "Order not found" } }, 404) };
    }
    return { service: "ops", response: jsonResponse({ order: rec.payload }, 200) };
  }

  return null;
}
