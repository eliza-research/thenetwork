import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertNoSecrets,
  auditExternalServices,
  bearerToken,
  captureExchange,
  computeContractHash,
  crc32,
  createCannedMatcher,
  createEmulatorServer,
  createPngFixture,
  createVoiceTranscriptMap,
  createWavFixture,
  diffShapes,
  extractShape,
  extractWavTranscriptTag,
  FaultArmory,
  formatCannedSseStream,
  loadManifest,
  manifestStatus,
  paginateSlice,
  pcm16Tone,
  readManifest,
  REDACTED,
  redactHeaders,
  redactPayload,
  redactUrl,
  RequestLog,
  resolveManifestStatus,
  runEmulateCommand,
  saveManifest,
  SecretLeakError,
  sendBytes,
  sendHtml,
  sendJson,
  sendRedirect,
  UnmatchedCannedRequestError,
  upsertManifestEntry,
  verifyEmulatorParity,
  verifyPkceS256,
  wrapEmulateService,
  type RunningEmulator,
} from "../index.ts";

const cleanupDirs: string[] = [];
const runningServers: RunningEmulator<any>[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (runningServers.length > 0) {
    const srv = runningServers.pop()!;
    await srv.stop();
  }
  while (cleanupDirs.length > 0) {
    fs.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 1. server.ts: Stateful HTTP + SSE + FaultArmory + Namespaces + Control Plane
// ---------------------------------------------------------------------------

describe("emulate/server", () => {
  it("isolates state by x-vibestack-namespace header and vibestack-ns cookie, supports control plane & atomic 0o600 persistence", async () => {
    const dir = makeTempDir("vs-emu-srv-");
    const stateFile = path.join(dir, "state.json");

    interface CounterState {
      count: number;
      items: string[];
    }

    const startServer = () =>
      createEmulatorServer<CounterState>({
        options: { stateFile },
        createInitial: () => ({ count: 0, items: [] }),
        onControl: (req, res, ctx) => {
          if (req.pathname === "/__control/seed" && req.method === "POST") {
            const label = String(req.params.label ?? "seeded");
            const state = ctx.getState();
            ctx.setState({ count: state.count + 10, items: [...state.items, label] });
            ctx.save();
            sendJson(res, 200, { ok: true, namespace: ctx.namespace, state: ctx.getState() });
            return true;
          }
          return false;
        },
        onRequest: (req, res, ctx) => {
          if (req.pathname === "/items" && req.method === "POST") {
            const state = ctx.getState();
            const name = String(req.params.name ?? "unnamed");
            const next: CounterState = { count: state.count + 1, items: [...state.items, name] };
            ctx.setState(next);
            ctx.save();
            sendJson(res, 201, { namespace: ctx.namespace, ...next });
            return;
          }
          if (req.pathname === "/items" && req.method === "GET") {
            sendJson(res, 200, { namespace: ctx.namespace, ...ctx.getState() });
            return;
          }
          if (req.pathname === "/html") {
            sendHtml(res, 200, "<h1>ok</h1>");
            return;
          }
          if (req.pathname === "/redirect") {
            sendRedirect(res, "https://app.local/callback?ok=1");
            return;
          }
          if (req.pathname === "/png") {
            sendBytes(res, 200, createPngFixture({ width: 4, height: 4 }), "image/png");
            return;
          }
          sendJson(res, 404, { error: "not_found" });
        },
      });

    const srv = await startServer();
    runningServers.push(srv);

    // Header namespace "alpha"
    const rAlpha = await fetch(`${srv.origin}/items`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibestack-namespace": "alpha" },
      body: JSON.stringify({ name: "a1" }),
    });
    expect(rAlpha.status).toBe(201);
    expect(await rAlpha.json()).toEqual({ namespace: "alpha", count: 1, items: ["a1"] });

    // Cookie namespace "beta"
    const rBeta = await fetch(`${srv.origin}/items`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "other=1; vibestack-ns=beta" },
      body: JSON.stringify({ name: "b1" }),
    });
    expect(rBeta.status).toBe(201);
    expect(await rBeta.json()).toEqual({ namespace: "beta", count: 1, items: ["b1"] });

    // Default namespace untouched
    expect(srv.getState()).toEqual({ count: 0, items: [] });
    expect(srv.getState("alpha")).toEqual({ count: 1, items: ["a1"] });
    expect(srv.getState("beta")).toEqual({ count: 1, items: ["b1"] });

    // Custom control route + /__control/state + /__control/requests
    const seedRes = await fetch(`${srv.origin}/__control/seed`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibestack-namespace": "alpha" },
      body: JSON.stringify({ label: "seeded-a" }),
    });
    expect(seedRes.status).toBe(200);

    const stateRes = await fetch(`${srv.origin}/__control/state?namespace=alpha`);
    const stateJson = (await stateRes.json()) as { state: CounterState };
    expect(stateJson.state).toEqual({ count: 11, items: ["a1", "seeded-a"] });

    const reqsAlpha = (await (await fetch(`${srv.origin}/__control/requests?namespace=alpha`)).json()) as {
      requests: { path: string; namespace: string }[];
    };
    expect(reqsAlpha.requests).toHaveLength(1);
    expect(reqsAlpha.requests[0]!.namespace).toBe("alpha");

    // Atomic file permissions 0o600
    const mode = fs.statSync(stateFile).mode & 0o777;
    expect(mode).toBe(0o600);

    // HTML, Redirect, Binary helpers + CORS OPTIONS
    const optRes = await fetch(`${srv.origin}/items`, {
      method: "OPTIONS",
      headers: { "access-control-request-headers": "X-Custom-Header" },
    });
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get("access-control-allow-headers")).toBe("X-Custom-Header");

    const htmlRes = await fetch(`${srv.origin}/html`);
    expect(await htmlRes.text()).toBe("<h1>ok</h1>");
    expect(htmlRes.headers.get("content-type")).toContain("text/html");

    const redirRes = await fetch(`${srv.origin}/redirect`, { redirect: "manual" });
    expect(redirRes.status).toBe(302);
    expect(redirRes.headers.get("location")).toBe("https://app.local/callback?ok=1");

    const binRes = await fetch(`${srv.origin}/png`);
    expect(binRes.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await binRes.arrayBuffer()).slice(0, 4)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));

    // Reset alpha only; beta persists
    await fetch(`${srv.origin}/__control/reset`, {
      method: "POST",
      headers: { "x-vibestack-namespace": "alpha" },
    });
    expect(srv.getState("alpha")).toEqual({ count: 0, items: [] });
    expect(srv.getState("beta")).toEqual({ count: 1, items: ["b1"] });

    // Restart from persisted stateFile preserves beta
    await srv.stop();
    runningServers.pop();
    const restarted = await startServer();
    runningServers.push(restarted);
    expect(restarted.getState("beta")).toEqual({ count: 1, items: ["b1"] });
    expect(restarted.getState("alpha")).toEqual({ count: 0, items: [] });
  });

  it("supports FaultArmory (glob, method, retryAfter, delayMs, stall, DELETE /__control/fault) and SseHub (replay, filter, broadcast, closeWhere)", async () => {
    const srv = await createEmulatorServer<{ events: { id: string; event: string; data: unknown; channel: string }[] }>({
      createInitial: () => ({ events: [] }),
      onRequest: (req, res, ctx) => {
        if (req.pathname === "/events") {
          const channel = req.query.channel ?? "general";
          ctx.sse.connect(res, {
            meta: { channel },
            replay: ctx.getState().events,
            filter: (env) => env.channel === channel,
          });
          return;
        }
        if (req.pathname.startsWith("/v1/")) {
          sendJson(res, 200, { ok: true, path: req.pathname, params: req.params });
          return;
        }
        sendJson(res, 404, { ok: false });
      },
    });
    runningServers.push(srv);

    // Arm a 429 fault with Retry-After on glob /v1/*/messages
    const armRes = await fetch(`${srv.origin}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        method: "POST",
        path: "/v1/*/messages",
        status: 429,
        retryAfter: 3,
        body: { error: "rate_limited" },
        remaining: 1,
      }),
    });
    expect(armRes.status).toBe(200);

    const limited = await fetch(`${srv.origin}/v1/chat/messages`, { method: "POST" });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("3");
    expect(await limited.json()).toEqual({ error: "rate_limited" });

    // Consumed -> next request succeeds
    const okRes = await fetch(`${srv.origin}/v1/chat/messages`, { method: "POST" });
    expect(okRes.status).toBe(200);

    // Arm delayMs without status -> delays then passes through
    await fetch(`${srv.origin}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/v1/slow", delayMs: 40, remaining: 1 }),
    });
    const t0 = performance.now();
    const slowRes = await fetch(`${srv.origin}/v1/slow`);
    expect(slowRes.status).toBe(200);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(25);

    // Arm stall + verify DELETE /__control/fault clears it
    await fetch(`${srv.origin}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/v1/stall", stall: true, remaining: 2 }),
    });
    const delRes = await fetch(`${srv.origin}/__control/fault`, { method: "DELETE" });
    expect((await delRes.json() as { armed: unknown[] }).armed).toHaveLength(0);
    const afterClear = await fetch(`${srv.origin}/v1/stall`);
    expect(afterClear.status).toBe(200);

    // SseHub replay + filter + live broadcast + closeWhere
    srv.setState({
      events: [
        { id: "1", event: "msg", data: { text: "for-sales" }, channel: "sales" },
        { id: "2", event: "msg", data: { text: "for-eng" }, channel: "eng" },
      ],
    });
    const sseController = new AbortController();
    const sseRes = await fetch(`${srv.origin}/events?channel=eng`, { signal: sseController.signal });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    let collected = "";
    const readUntil = async (needle: string): Promise<void> => {
      while (!collected.includes(needle)) {
        const { done, value } = await reader.read();
        if (done) break;
        collected += decoder.decode(value, { stream: true });
      }
    };

    await readUntil("for-eng");
    expect(collected).not.toContain("for-sales");

    srv.sse.broadcast({ id: "3", event: "msg", data: { text: "live-eng" }, channel: "eng" });
    srv.sse.broadcast({ id: "4", event: "msg", data: { text: "live-sales" }, channel: "sales" });
    await readUntil("live-eng");
    expect(collected).not.toContain("live-sales");

    srv.sse.closeWhere((meta) => meta?.channel === "eng");
    const endChunk = await reader.read();
    expect(endChunk.done).toBe(true);
    sseController.abort();
  });

  it("enforces 1 MB body limit, guards prototype pollution, and provides auth/PKCE/pagination helpers", async () => {
    const srv = await createEmulatorServer<Record<string, never>>({
      options: { maxBodyBytes: 256 },
      createInitial: () => ({}),
      onRequest: (req, res) => {
        sendJson(res, 200, {
          bearer: bearerToken(req.headers) ?? null,
          hasProtoParam: Object.hasOwn(req.params, "__proto__"),
          hasConstructorParam: Object.hasOwn(req.params, "constructor"),
          safe: req.params.safe ?? null,
        });
      },
    });
    runningServers.push(srv);

    // Oversized body -> 413
    const tooBig = await fetch(`${srv.origin}/upload`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ data: "x".repeat(400) }),
    });
    expect(tooBig.status).toBe(413);

    // Prototype pollution attempt in JSON + query + bearerToken
    const safeRes = await fetch(`${srv.origin}/check?__proto__=bad&safe=ok`, {
      method: "POST",
      headers: {
        authorization: "Bearer my-token-123",
        "content-type": "application/json",
      },
      body: '{"__proto__":{"polluted":true},"constructor":"bad","safe":"from-body"}',
    });
    expect(safeRes.status).toBe(200);
    expect(await safeRes.json()).toEqual({
      bearer: "my-token-123",
      hasProtoParam: false,
      hasConstructorParam: false,
      safe: "from-body",
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // PKCE S256
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
    expect(verifyPkceS256(verifier, challenge)).toBe(true);
    expect(verifyPkceS256("wrong-verifier", challenge)).toBe(false);

    // paginateSlice
    const p1 = paginateSlice(["a", "b", "c", "d", "e"], undefined, 2);
    expect(p1.items).toEqual(["a", "b"]);
    expect(p1.hasMore).toBe(true);
    const p2 = paginateSlice(["a", "b", "c", "d", "e"], p1.nextCursor, 2);
    expect(p2.items).toEqual(["c", "d"]);
    const p3 = paginateSlice(["a", "b", "c", "d", "e"], p2.nextCursor, 2);
    expect(p3.items).toEqual(["e"]);
    expect(p3.hasMore).toBe(false);
    expect(p3.nextCursor).toBe("");

    // RequestLog ring buffer cap & FaultArmory unit test
    const log = new RequestLog(2);
    const fakeReq = (p: string) => ({
      method: "GET",
      url: new URL(`http://127.0.0.1${p}`),
      pathname: p,
      namespace: "default",
      cookies: {},
      query: {},
      headers: {},
      rawBody: "",
      body: undefined,
      params: {},
    });
    log.record(fakeReq("/1"));
    log.record(fakeReq("/2"));
    log.record(fakeReq("/3"));
    expect(log.list().map((r) => r.path)).toEqual(["/2", "/3"]);

    const armory = new FaultArmory();
    armory.arm({ path: "/api/*", status: 500, remaining: 1 });
    expect(armory.consume("GET", "/api/x")?.status).toBe(500);
    expect(armory.consume("GET", "/api/x")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 2. fixtures.ts: Canned matcher, PNG binary, WAV/PCM16 & VoiceTranscriptMap
// ---------------------------------------------------------------------------

describe("emulate/fixtures", () => {
  it("matches canned rules by textContains/model/tool/path/turn/callCount, sequences tool loops, and throws strictly on unmatched", () => {
    interface ChatReq {
      path?: string;
      model?: string;
      tools?: { function: { name: string } }[];
      messages: { role: string; content: string }[];
    }
    interface ChatRes {
      type: "tool_call" | "text" | "sse";
      payload: string;
    }

    const matcher = createCannedMatcher<ChatReq, ChatRes>({
      name: "llm-qa",
      strict: true,
      rules: [
        {
          id: "weather-loop",
          path: "/v1/chat/completions",
          model: /^gpt-4/,
          tool: "get_weather",
          textContains: ["weather", "tokyo"],
          sequence: [
            { type: "tool_call", payload: "get_weather({city:'Tokyo'})" },
            (_req, ctx) => ({ type: "text", payload: `Tokyo is 22C (turn ${ctx.turn})` }),
          ],
        },
        {
          id: "stream-hello",
          textContains: "stream",
          respond: {
            type: "sse",
            payload: formatCannedSseStream(
              [
                { event: "delta", data: { text: "Hel" } },
                { event: "delta", data: { text: "lo" } },
              ],
              { doneSentinel: true },
            ),
          },
        },
      ],
    });

    const weatherReq: ChatReq = {
      path: "/v1/chat/completions",
      model: "gpt-4o",
      tools: [{ function: { name: "get_weather" } }],
      messages: [{ role: "user", content: "What is the weather in Tokyo?" }],
    };

    expect(matcher.match(weatherReq)).toEqual({ type: "tool_call", payload: "get_weather({city:'Tokyo'})" });
    expect(matcher.match(weatherReq)).toEqual({ type: "text", payload: "Tokyo is 22C (turn 2)" });
    expect(matcher.callCount).toBe(2);

    const sseRes = matcher.match({ messages: [{ role: "user", content: "please stream" }] });
    expect(sseRes.type).toBe("sse");
    expect(sseRes.payload).toContain('data: {"text":"Hel"}');
    expect(sseRes.payload).toContain("data: [DONE]");

    expect(() =>
      matcher.match({ path: "/v1/chat/completions", model: "gpt-4o", messages: [{ role: "user", content: "unmapped prompt" }] }),
    ).toThrow(UnmatchedCannedRequestError);

    matcher.reset();
    expect(matcher.callCount).toBe(0);
    expect(matcher.match(weatherReq).type).toBe("tool_call");
  });

  it("generates a 100% spec-compliant PNG with valid signature, CRCs, IHDR, and zlib-inflatable RGBA scanlines", () => {
    const png = createPngFixture({ width: 8, height: 6, rgba: [10, 20, 30, 255] });

    // Verify 8-byte PNG signature
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    // Walk chunks and verify CRC32 of every chunk
    let offset = 8;
    const chunks: { type: string; data: Buffer }[] = [];
    while (offset < png.byteLength) {
      const length = png.readUInt32BE(offset);
      const typeBuf = png.subarray(offset + 4, offset + 8);
      const data = png.subarray(offset + 8, offset + 8 + length);
      const storedCrc = png.readUInt32BE(offset + 8 + length);
      expect(crc32([typeBuf, data])).toBe(storedCrc);
      chunks.push({ type: typeBuf.toString("ascii"), data });
      offset += 12 + length;
    }

    expect(chunks.map((c) => c.type)).toEqual(["IHDR", "IDAT", "IEND"]);
    const ihdr = chunks[0]!.data;
    expect(ihdr.readUInt32BE(0)).toBe(8); // width
    expect(ihdr.readUInt32BE(4)).toBe(6); // height
    expect(ihdr[8]).toBe(8); // bit depth
    expect(ihdr[9]).toBe(6); // RGBA

    // Inflate IDAT and verify scanline bytes
    const raw = inflateSync(chunks[1]!.data);
    expect(raw.byteLength).toBe(6 * (1 + 8 * 4));
    expect(raw[0]).toBe(0); // filter byte
    expect([...raw.subarray(1, 5)]).toEqual([10, 20, 30, 255]);
  });

  it("generates valid RIFF/WAVE PCM16 audio buffers and supports deterministic VoiceTranscriptMap STT/TTS roundtrip", () => {
    const pcm = pcm16Tone({ durationMs: 100, sampleRate: 16_000, frequencyHz: 440 });
    expect(pcm.byteLength).toBe(1600 * 2);

    const wav = createWavFixture({
      durationMs: 100,
      sampleRate: 16_000,
      frequencyHz: 440,
      transcriptTag: "turn on kitchen lights",
    });
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readUInt32LE(4)).toBe(wav.byteLength - 8);
    expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
    expect(wav.toString("ascii", 12, 16)).toBe("fmt ");
    expect(wav.readUInt16LE(20)).toBe(1); // PCM
    expect(wav.readUInt16LE(22)).toBe(1); // mono
    expect(wav.readUInt32LE(24)).toBe(16_000); // sampleRate
    expect(wav.readUInt16LE(34)).toBe(16); // bitsPerSample
    expect(wav.toString("ascii", 36, 40)).toBe("data");
    expect(wav.readUInt32LE(40)).toBe(1600 * 2);
    expect(extractWavTranscriptTag(wav)).toBe("turn on kitchen lights");

    const voiceMap = createVoiceTranscriptMap(["check my calendar"]);
    const ttsWav = voiceMap.synthesize("check my calendar");
    expect(voiceMap.transcribe(ttsWav)).toBe("check my calendar");
    const entry = voiceMap.register("book a table for two");
    expect(voiceMap.transcribe(entry.pcm)).toBe("book a table for two");
    expect(voiceMap.transcribe(entry.wav)).toBe("book a table for two");
  });
});

// ---------------------------------------------------------------------------
// 3. verify.ts: Secret redaction/refusal, shape diffing, capture & parity
// ---------------------------------------------------------------------------

describe("emulate/verify", () => {
  it("redacts headers, URLs, secret JSON keys, and token patterns, and refuses unredacted secrets", () => {
    const fakeJwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const fakeSk = "sk_live_9999999999999999";
    const fakeGh = "ghp_1234567890abcdef1234567890abcdef";
    const fakeSlack = "xoxb-1234567890-abcdef123456";
    const fakeGoogle = "AIzaSyD-1234567890abcdef1234567890";

    const headers = redactHeaders({
      Authorization: `Bearer ${fakeJwt}`,
      Cookie: "session=secret-cookie",
      "X-Api-Key": fakeSk,
      "Content-Type": "application/json",
    });
    expect(headers).toEqual({
      authorization: REDACTED,
      cookie: REDACTED,
      "x-api-key": REDACTED,
      "content-type": "application/json",
    });

    const safeUrl = redactUrl(`https://user:pass@maps.googleapis.com/maps/api/geocode/json?address=NYC&key=${fakeGoogle}&token=abc`);
    expect(safeUrl).not.toContain(fakeGoogle);
    expect(safeUrl).not.toContain("pass");
    expect(safeUrl).toContain("address=NYC");

    const payload = redactPayload({
      apiKey: "plain-secret-val",
      nested: {
        password: "hunter2",
        credential: "cred-1",
        authToken: fakeSlack,
        github: fakeGh,
      },
      usage: {
        prompt_tokens: 42,
        total_tokens: 100,
      },
    });
    expect(payload).toEqual({
      apiKey: REDACTED,
      nested: {
        password: REDACTED,
        credential: REDACTED,
        authToken: REDACTED,
        github: REDACTED,
      },
      usage: {
        prompt_tokens: 42,
        total_tokens: 100,
      },
    });

    expect(() => assertNoSecrets(payload)).not.toThrow();
    expect(() => assertNoSecrets({ note: `leaked ${fakeSk}` })).toThrow(SecretLeakError);
    expect(() => assertNoSecrets({ note: fakeJwt })).toThrow(SecretLeakError);
    expect(() => assertNoSecrets({ note: fakeGh })).toThrow(SecretLeakError);
    expect(() => assertNoSecrets({ note: fakeSlack })).toThrow(SecretLeakError);
    expect(() => assertNoSecrets({ note: fakeGoogle })).toThrow(SecretLeakError);
    expect(() => assertNoSecrets({ headers: { authorization: "Bearer real-token-here" } })).toThrow(SecretLeakError);

    // Error message must never leak the raw secret value itself
    try {
      assertNoSecrets({ token: fakeSk });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).not.toContain(fakeSk);
    }
  });

  it("extracts canonical shapes ignoring volatile values/keys and diffs status, content-type, keys, nullability, and array items", () => {
    const realPayload = {
      id: "550e8400-e29b-41d4-a716-446655440000",
      created: 1733200000,
      createdAt: "2026-12-03T12:00:00Z",
      request_id: "req_real_123456",
      nonce: "nonce-real",
      signature: "sig-real",
      customIgnored: "real-only",
      choices: [
        { index: 0, message: { role: "assistant", content: "Hello" } },
        { index: 1, message: { role: "assistant", content: null } },
      ],
    };

    const emuPayload = {
      id: "11111111-2222-4333-8444-555555555555",
      created: 1700000001,
      createdAt: "2025-01-01T00:00:00.000Z",
      choices: [{ index: 0, message: { role: "assistant", content: "Deterministic reply" } }],
    };

    const shapeReal = extractShape(realPayload, { ignoreKeys: ["customIgnored"] });
    const shapeEmu = extractShape(emuPayload, { ignoreKeys: ["customIgnored"] });
    expect(diffShapes(shapeReal, shapeEmu).ok).toBe(true);

    // Catch status, content-type, missing key, nullability mismatch, and array item type mismatch
    const badDiff = diffShapes(
      {
        status: 200,
        contentType: "application/json",
        body: extractShape({ ok: true, name: "alice", items: [{ count: 1 }] }),
      },
      {
        status: 201,
        contentType: "text/plain",
        body: extractShape({ ok: true, name: null, items: [{ count: "one" }], extra: 1 }),
      },
    );
    expect(badDiff.ok).toBe(false);
    const kinds = badDiff.issues.map((i) => i.kind);
    expect(kinds).toContain("status");
    expect(kinds).toContain("content-type");
    expect(kinds).toContain("nullability-mismatch");
    expect(kinds).toContain("type-mismatch");
    expect(kinds).toContain("extra-key");
  });

  it("captures redacted real-API exchange and verifies emulator parity end-to-end", async () => {
    const realServer = await createEmulatorServer<Record<string, never>>({
      createInitial: () => ({}),
      onRequest: (_req, res) => {
        sendJson(
          res,
          200,
          {
            id: "550e8400-e29b-41d4-a716-446655440000",
            request_id: "req_live_999999",
            model: "llama-3.3-70b",
            usage: { prompt_tokens: 10, completion_tokens: 5 },
            apiKey: "sk_live_secret_value_123456",
          },
          { "set-cookie": "sid=secret123" },
        );
      },
    });
    runningServers.push(realServer);

    const capture = await captureExchange({
      method: "POST",
      url: `${realServer.origin}/v1/chat/completions?api_key=AIzaSyD-1234567890abcdef1234567890`,
      headers: { authorization: "Bearer sk_live_header_secret_123456" },
      body: { model: "llama-3.3-70b", messages: [{ role: "user", content: "hi" }] },
    });

    expect(capture.request.headers.authorization).toBe(REDACTED);
    expect(capture.response.headers["set-cookie"]).toBe(REDACTED);
    expect((capture.response.body as Record<string, unknown>).apiKey).toBe(REDACTED);
    expect(() => assertNoSecrets(capture)).not.toThrow();

    // Matching emulator passes parity
    const goodEmu = await createEmulatorServer<Record<string, never>>({
      createInitial: () => ({}),
      onRequest: (_req, res) => {
        sendJson(res, 200, {
          id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
          model: "llama-3.3-70b",
          usage: { prompt_tokens: 1, completion_tokens: 2 },
          apiKey: "[REDACTED]",
        });
      },
    });
    runningServers.push(goodEmu);

    const pass = await verifyEmulatorParity({
      realCapture: capture,
      emulatorOrigin: goodEmu.origin,
      path: "/v1/chat/completions",
      method: "POST",
    });
    expect(pass.ok).toBe(true);
    expect(pass.issues).toHaveLength(0);

    // Drifted emulator fails parity
    const badEmu = await createEmulatorServer<Record<string, never>>({
      createInitial: () => ({}),
      onRequest: (_req, res) => {
        sendJson(res, 200, { id: 123, model: "llama-3.3-70b" });
      },
    });
    runningServers.push(badEmu);

    const fail = await verifyEmulatorParity({
      realCapture: capture,
      emulatorOrigin: badEmu.origin,
      path: "/v1/chat/completions",
      method: "POST",
    });
    expect(fail.ok).toBe(false);
    expect(fail.issues.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 4. registry.ts: Contract hash staleness, codebase audit & wrapEmulateService
// ---------------------------------------------------------------------------

describe("emulate/registry", () => {
  it("detects contractHash staleness automatically when verified emulator files change", () => {
    const root = makeTempDir("vs-emu-reg-");
    const emuFile = path.join(root, "emulators", "stripe.ts");
    fs.mkdirSync(path.dirname(emuFile), { recursive: true });
    fs.writeFileSync(emuFile, "export const stripeVersion = 1;\n");

    const hash1 = computeContractHash(root, ["emulators/stripe.ts"]);
    saveManifest(root, {
      version: 1,
      entries: [
        {
          service: "stripe",
          kind: "http",
          provider: "vibestack-custom",
          baseUrlEnv: "STRIPE_BASE_URL",
          files: ["emulators/stripe.ts"],
          status: "verified",
          contractHash: hash1,
          verifiedAt: "2026-12-03T12:00:00Z",
        },
        {
          service: "slack",
          kind: "http",
          provider: "vibestack-custom",
          baseUrlEnv: "SLACK_BASE_URL",
          files: [],
          status: "unverified",
          contractHash: "",
        },
      ],
    });

    const initial = resolveManifestStatus(root, loadManifest(root));
    expect(initial.summary).toEqual({ total: 2, verified: 1, unverified: 1, stale: 0 });

    // Edit emulator source -> automatically flips from verified -> stale!
    fs.writeFileSync(emuFile, "export const stripeVersion = 2;\n");
    const afterEdit = resolveManifestStatus(root, loadManifest(root));
    expect(afterEdit.summary).toEqual({ total: 2, verified: 0, unverified: 1, stale: 1 });
    const stripeEntry = afterEdit.entries.find((e) => e.service === "stripe")!;
    expect(stripeEntry.effectiveStatus).toBe("stale");
    expect(stripeEntry.reason).toContain("contractHash changed");
  });

  it("audits workspace src/ for external URLs, env vars, and SDK imports against emulators/manifest.json", () => {
    const root = makeTempDir("vs-emu-audit-");
    const srcDir = path.join(root, "apps", "app", "src");
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(
      path.join(srcDir, "clients.ts"),
      [
        'import OpenAI from "openai";',
        'import Stripe from "stripe";',
        'const wsUrl = "wss://api.cartesia.ai/tts/websocket";',
        'const slackKey = process.env.SLACK_API_KEY;',
        'const local = "http://127.0.0.1:3000/api";',
        "export { OpenAI, Stripe, wsUrl, slackKey, local };",
      ].join("\n"),
    );

    const before = auditExternalServices(root);
    expect(before.ok).toBe(false);
    const uncoveredNames = before.uncovered.map((s) => s.service).sort();
    expect(uncoveredNames).toEqual(["cartesia", "openai", "slack", "stripe"]);

    // Register all 4 services in manifest
    saveManifest(root, {
      version: 1,
      entries: uncoveredNames.map((service) => ({
        service,
        kind: service === "cartesia" ? "voice" : service === "openai" ? "llm" : "http",
        provider: "vibestack-custom",
        baseUrlEnv: `${service.toUpperCase()}_BASE_URL`,
        files: [],
        status: "unverified",
        contractHash: "",
      })),
    });

    const after = auditExternalServices(root);
    expect(after.ok).toBe(true);
    expect(after.uncovered).toHaveLength(0);
    expect(after.covered).toHaveLength(4);
  });

  it("wraps a Fetch-compatible (@emulators/core style) handler with control plane and fault injection", async () => {
    let calls = 0;
    const wrapped = await wrapEmulateService({
      service: "vercel-emulate-ai",
      target: {
        name: "ai",
        fetch: (request: Request) => {
          calls += 1;
          return new Response(
            JSON.stringify({
              calls,
              ns: request.headers.get("x-vibestack-namespace"),
              path: new URL(request.url).pathname,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
        reset: () => {
          calls = 0;
        },
      },
    });
    runningServers.push(wrapped);

    const r1 = await fetch(`${wrapped.origin}/v1/models`, {
      headers: { "x-vibestack-namespace": "qa-1" },
    });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ calls: 1, ns: "qa-1", path: "/v1/models" });

    // Inject fault via Vibestack control plane
    await fetch(`${wrapped.origin}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/v1/*", status: 503, remaining: 1 }),
    });
    expect((await fetch(`${wrapped.origin}/v1/models`)).status).toBe(503);

    // Reset invokes wrapped handler's reset()
    await fetch(`${wrapped.origin}/__control/reset`, { method: "POST" });
    const r2 = await fetch(`${wrapped.origin}/v1/models`);
    expect(await r2.json()).toEqual({ calls: 1, ns: "default", path: "/v1/models" });
  });
});

// ---------------------------------------------------------------------------
// 5. cli.ts: audit, status (--strict-verified), capture, verify (--json)
// ---------------------------------------------------------------------------

describe("emulate/cli", () => {
  it("runs audit, status, capture, and verify subcommands with --json and stamps manifest on pass", async () => {
    const root = makeTempDir("vs-emu-cli-");
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.mkdirSync(path.join(root, "emulators"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "api.ts"), 'export const url = "https://api.stripe.com/v1/customers";\n');
    fs.writeFileSync(path.join(root, "emulators", "stripe.ts"), "export const v = 1;\n");

    const runCli = async (args: string[]) => {
      const lines: string[] = [];
      const errors: string[] = [];
      const code = await runEmulateCommand(args, root, {
        stdout: (l) => lines.push(l),
        stderr: (l) => errors.push(l),
      });
      return { code, stdout: lines.join("\n"), stderr: errors.join("\n") };
    };

    // 1. audit -> uncovered stripe -> exit 1
    const audit1 = await runCli(["audit", "--json"]);
    expect(audit1.code).toBe(1);
    expect((JSON.parse(audit1.stdout) as { uncovered: { service: string }[] }).uncovered.map((u) => u.service)).toEqual([
      "stripe",
    ]);

    // Register unverified stripe entry
    saveManifest(root, {
      version: 1,
      entries: [
        {
          service: "stripe",
          kind: "http",
          provider: "vibestack-custom",
          baseUrlEnv: "STRIPE_BASE_URL",
          files: ["emulators/stripe.ts"],
          status: "unverified",
          contractHash: "",
        },
      ],
    });

    // 2. audit now passes -> exit 0
    const audit2 = await runCli(["audit", "--json"]);
    expect(audit2.code).toBe(0);

    // 3. status warns on unverified: exits 0 by default, exits 1 with --strict-verified
    const stDefault = await runCli(["status", "--json"]);
    expect(stDefault.code).toBe(0);
    expect((JSON.parse(stDefault.stdout) as { summary: { unverified: number } }).summary.unverified).toBe(1);

    const stStrict = await runCli(["status", "--strict-verified", "--json"]);
    expect(stStrict.code).toBe(1);

    // 4. Start live-like upstream + matching local emulator, run capture then verify
    const upstream = await createEmulatorServer<Record<string, never>>({
      createInitial: () => ({}),
      onRequest: (_req, res) => {
        sendJson(res, 200, {
          object: "list",
          data: [{ id: "cus_123", email: "a@example.com", created: 1733200000 }],
          request_id: "req_upstream_99",
        });
      },
    });
    const localEmu = await createEmulatorServer<Record<string, never>>({
      createInitial: () => ({}),
      onRequest: (_req, res) => {
        sendJson(res, 200, {
          object: "list",
          data: [{ id: "cus_local", email: "b@example.com", created: 1700000001 }],
        });
      },
    });
    runningServers.push(upstream, localEmu);

    const cap = await runCli([
      "capture",
      "--service",
      "stripe",
      "--url",
      `${upstream.origin}/v1/customers`,
      "--method",
      "GET",
      "--header",
      "Authorization: Bearer sk_live_cli_secret_987654",
      "--out",
      "emulators/captures/stripe/customers.json",
      "--json",
    ]);
    expect(cap.code).toBe(0);
    const capFileText = fs.readFileSync(path.join(root, "emulators/captures/stripe/customers.json"), "utf8");
    expect(capFileText).not.toContain("sk_live_cli_secret_987654");

    const ver = await runCli([
      "verify",
      "--service",
      "stripe",
      "--capture",
      "emulators/captures/stripe/customers.json",
      "--emulator-url",
      localEmu.origin,
      "--json",
    ]);
    expect(ver.code).toBe(0);
    const verJson = JSON.parse(ver.stdout) as { ok: boolean; manifestEntry: { status: string; contractHash: string; verifiedEndpoints: string[] } };
    expect(verJson.ok).toBe(true);
    expect(verJson.manifestEntry.status).toBe("verified");
    expect(verJson.manifestEntry.contractHash).toBe(computeContractHash(root, ["emulators/stripe.ts"]));
    expect(verJson.manifestEntry.verifiedEndpoints).toEqual(["GET /v1/customers"]);

    // 5. status --strict-verified now passes -> exit 0!
    const stStrictPass = await runCli(["status", "--strict-verified", "--json"]);
    expect(stStrictPass.code).toBe(0);

    // 6. Modifying emulator file makes status --strict-verified fail (stale)!
    fs.writeFileSync(path.join(root, "emulators", "stripe.ts"), "export const v = 2;\n");
    const stStale = await runCli(["status", "--strict-verified", "--json"]);
    expect(stStale.code).toBe(1);
    expect((JSON.parse(stStale.stdout) as { summary: { stale: number } }).summary.stale).toBe(1);

    // 7. Malformed --header and error messages never echo raw secrets
    const badHeader = await runCli([
      "capture",
      "--service",
      "stripe",
      "--url",
      `${upstream.origin}/v1/customers`,
      "--header",
      "sk_live_must_not_echo_999999",
      "--json",
    ]);
    expect(badHeader.code).toBe(1);
    expect(badHeader.stdout).not.toContain("sk_live_must_not_echo_999999");
    expect(badHeader.stderr).not.toContain("sk_live_must_not_echo_999999");

    const badUrlErr = await runCli([
      "capture",
      "--service",
      "stripe",
      "--url",
      "http://127.0.0.1:1/fail?api_key=supersecret123",
      "--json",
    ]);
    expect(badUrlErr.code).toBe(1);
    expect(badUrlErr.stdout).not.toContain("supersecret123");
  });
});

// ---------------------------------------------------------------------------
// 6. Verifier security & edge-case regressions
// ---------------------------------------------------------------------------

describe("emulate/verifier-regressions", () => {
  it("redacts and detects plural secret keys, secret arrays, Basic auth, inline URL userinfo, relative URLs, fragments, signed_url, location, and array headers", async () => {
    const raw = {
      cookies: ["sid=raw-session-1", "csrf=raw-csrf-2"],
      api_keys: ["raw-key-1"],
      access_tokens: ["raw-tok-1"],
      passwords: ["hunter2"],
      signatures: ["sig-raw"],
      note: "Basic dXNlcjpwYXNz and https://alice:s3cr3t@api.example.com/v1?token=abc#access_token=frag123",
      signed_url: "https://storage.example.com/file.png?X-Amz-Signature=deadbeef&ok=1",
      rel: "/v1/callback?api_key=relsecret#id_token=fragsecret",
    };

    expect(() => assertNoSecrets({ cookies: ["sid=raw"] })).toThrow(SecretLeakError);
    expect(() => assertNoSecrets({ api_keys: ["raw"] })).toThrow(SecretLeakError);
    expect(() => assertNoSecrets({ note: "Basic dXNlcjpwYXNz" })).toThrow(SecretLeakError);
    expect(() => assertNoSecrets({ note: "https://alice:s3cr3t@api.example.com/v1" })).toThrow(SecretLeakError);
    expect(() => assertNoSecrets({ url: "/v1?api_key=raw" })).toThrow(SecretLeakError);
    expect(() => assertNoSecrets({ url: "https://app.test/cb#access_token=fragraw" })).toThrow(SecretLeakError);
    expect(() => assertNoSecrets({ headers: { "set-cookie": ["sid=raw"] } })).toThrow(SecretLeakError);

    const clean = redactPayload(raw);
    expect(clean.cookies).toEqual([REDACTED, REDACTED]);
    expect(clean.api_keys).toEqual([REDACTED]);
    expect(clean.access_tokens).toEqual([REDACTED]);
    expect(clean.passwords).toEqual([REDACTED]);
    expect(clean.signatures).toEqual([REDACTED]);
    expect(clean.note).not.toContain("dXNlcjpwYXNz");
    expect(clean.note).not.toContain("s3cr3t");
    expect(clean.note).not.toContain("frag123");
    expect(clean.signed_url).not.toContain("deadbeef");
    expect(clean.rel).not.toContain("relsecret");
    expect(clean.rel).not.toContain("fragsecret");
    expect(() => assertNoSecrets(clean)).not.toThrow();

    expect(redactUrl("/v1?api_key=raw#access_token=frag")).not.toContain("raw");
    expect(redactUrl("/v1?api_key=raw#access_token=frag")).not.toContain("frag");

    const hdrs = redactHeaders({ location: "/oauth/done?code=secretcode#access_token=fragtok" });
    expect(hdrs.location).not.toContain("secretcode");
    expect(hdrs.location).not.toContain("fragtok");

    // captureExchange with signed_url + location header succeeds cleanly with zero SecretLeakError
    const srv = await createEmulatorServer<Record<string, never>>({
      createInitial: () => ({}),
      onRequest: (_req, res) => {
        sendJson(
          res,
          200,
          { signed_url: "https://cdn.test/img.png?signature=sig123&size=lg", ok: true },
          { location: "https://app.test/cb?code=abc#access_token=xyz" },
        );
      },
    });
    runningServers.push(srv);
    const cap = await captureExchange({ url: `${srv.origin}/signed` });
    expect(cap.response.headers.location).not.toContain("abc");
    expect(cap.response.headers.location).not.toContain("xyz");
    expect((cap.response.body as { signed_url: string }).signed_url).not.toContain("sig123");
  });

  it("does not misclassify plain JSON objects containing a `kind` property as ShapeNode", () => {
    const d1 = diffShapes({ kind: "object", id: 1 }, { kind: "object", id: "wrong" });
    expect(d1.ok).toBe(false);
    expect(d1.issues.some((i) => i.path === "$.id")).toBe(true);

    const d2 = diffShapes({ kind: "string", extra: 1 }, { kind: "string", extra: "bad" });
    expect(d2.ok).toBe(false);
    expect(d2.issues.some((i) => i.path === "$.extra")).toBe(true);
  });

  it("preserves other namespaces on default reset, blocks forbidden namespace keys, cancels delay timers on stop, and fixes wrapEmulateService/audit/RegExp edge cases", async () => {
    let onRequestAfterStop = false;
    const srv = await createEmulatorServer<{ n: number }>({
      options: { maxBodyBytes: 64 },
      createInitial: () => ({ n: 0 }),
      onRequest: (req, res, ctx) => {
        if (req.pathname === "/slow") onRequestAfterStop = true;
        const cur = ctx.getState();
        ctx.setState({ n: cur.n + 1 });
        sendJson(res, 200, { ns: ctx.namespace, n: cur.n + 1 });
      },
    });
    runningServers.push(srv);

    // Forbidden namespace header falls back to default without polluting prototypes
    const protoRes = await fetch(`${srv.origin}/hit`, { headers: { "x-vibestack-namespace": "__proto__" } });
    expect(await protoRes.json()).toEqual({ ns: "default", n: 1 });
    expect(srv.listNamespaces()).toEqual(["default"]);

    // Populate namespace "other" + arm fault for "other"
    await fetch(`${srv.origin}/hit`, { headers: { "x-vibestack-namespace": "other" } });
    await fetch(`${srv.origin}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibestack-namespace": "other" },
      body: JSON.stringify({ path: "/hit", status: 503, remaining: 1 }),
    });

    // Reset default namespace (no header, no all:true) must NOT wipe "other" requests or faults
    await fetch(`${srv.origin}/__control/reset`, { method: "POST" });
    expect(srv.requests.list({ namespace: "other" })).toHaveLength(1);
    expect(srv.faults.list("other")).toHaveLength(1);
    expect((await fetch(`${srv.origin}/hit`, { headers: { "x-vibestack-namespace": "other" } })).status).toBe(503);

    // Cancel pending delay timer cleanly on stop()
    await fetch(`${srv.origin}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/slow", delayMs: 5000, remaining: 1 }),
    });
    const slowPromise = fetch(`${srv.origin}/slow`).catch(() => null);
    await new Promise((r) => setTimeout(r, 20));
    await srv.stop();
    runningServers.pop();
    await slowPromise;
    expect(onRequestAfterStop).toBe(false);

    // wrapEmulateService: real bound port, async reset, multiple set-cookie headers
    let asyncResetDone = false;
    const wrapped = await wrapEmulateService({
      service: "multi-cookie",
      target: {
        fetch: (request: Request) => {
          const headers = new Headers({ "content-type": "application/json" });
          headers.append("set-cookie", "a=1; Path=/");
          headers.append("set-cookie", "b=2; Path=/");
          return new Response(JSON.stringify({ url: request.url }), { status: 200, headers });
        },
        reset: async () => {
          await new Promise((r) => setTimeout(r, 10));
          asyncResetDone = true;
        },
      },
    });
    runningServers.push(wrapped);

    const wRes = await fetch(`${wrapped.origin}/ping`);
    const wJson = (await wRes.json()) as { url: string };
    expect(wJson.url).toBe(`${wrapped.origin}/ping`);
    expect(wJson.url).not.toContain(":0");
    expect(wRes.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);

    await fetch(`${wrapped.origin}/__control/reset`, { method: "POST" });
    expect(asyncResetDone).toBe(true);

    // Global RegExp in createCannedMatcher works repeatedly
    const gMatcher = createCannedMatcher<{ model: string }, string>({
      rules: [{ model: /^gpt-/g, respond: "ok" }],
    });
    expect(gMatcher.match({ model: "gpt-4o" })).toBe("ok");
    expect(gMatcher.match({ model: "gpt-4o" })).toBe("ok");

    // auditExternalServices: maps.googleapis.com -> google-maps, inline // comment ignored
    const auditDir = makeTempDir("vs-emu-audit-inline-");
    fs.mkdirSync(path.join(auditDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(auditDir, "src", "geo.ts"),
      [
        'export const maps = "https://maps.googleapis.com/maps/api/geocode/json"; // not "https://api.stripe.com/v1"',
        "export const ok = 1; // process.env.SLACK_API_KEY",
      ].join("\n"),
    );
    const auditRes = auditExternalServices(auditDir);
    expect(auditRes.uncovered.map((s) => s.service)).toEqual(["google-maps"]);
  });

  it("supports per-route preflightHeaders, onUpgrade WebSocket/socket handlers with namespace context, and filters RFC 2606 + meta/stories fixtures", async () => {
    const srv = await createEmulatorServer<{ upgrades: string[] }>({
      createInitial: () => ({ upgrades: [] }),
      preflightHeaders: (pathname) => (pathname.startsWith("/slack/") ? "Authorization, X-Slack-Workspace" : undefined),
      onRequest: (_req, res, ctx) => {
        sendJson(res, 200, { namespace: ctx.namespace, upgrades: ctx.getState().upgrades });
      },
      onUpgrade: (req, socket, _head, ctx) => {
        const cur = ctx.getState();
        ctx.setState({ upgrades: [...cur.upgrades, req.url ?? "/"] });
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Ns: ${ctx.namespace}\r\n\r\n`,
        );
      },
    });
    runningServers.push(srv);

    // 1. preflightHeaders overrides /slack/* and falls back elsewhere
    const slackPreflight = await fetch(`${srv.origin}/slack/chat.postMessage`, {
      method: "OPTIONS",
      headers: { "access-control-request-headers": "X-Ignored" },
    });
    expect(slackPreflight.status).toBe(204);
    expect(slackPreflight.headers.get("access-control-allow-headers")).toBe("Authorization, X-Slack-Workspace");

    const otherPreflight = await fetch(`${srv.origin}/other`, {
      method: "OPTIONS",
      headers: { "access-control-request-headers": "X-Fallback-Header" },
    });
    expect(otherPreflight.status).toBe(204);
    expect(otherPreflight.headers.get("access-control-allow-headers")).toBe("X-Fallback-Header");

    // 2. onUpgrade resolves namespace, mutates state, and tears down open upgrade sockets on stop()
    const rawResponse = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection({ host: "127.0.0.1", port: srv.port }, () => {
        sock.write(
          [
            "GET /ws/voice HTTP/1.1",
            `Host: 127.0.0.1:${srv.port}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "X-Vibestack-Namespace: voice-ns",
            "",
            "",
          ].join("\r\n"),
        );
      });
      sock.once("data", (chunk) => {
        resolve(chunk.toString("utf8"));
      });
      sock.once("error", reject);
    });
    expect(rawResponse).toContain("101 Switching Protocols");
    expect(rawResponse).toContain("X-Ns: voice-ns");
    expect(srv.getState("voice-ns")).toEqual({ upgrades: ["/ws/voice"] });
    expect(srv.getState("default")).toEqual({ upgrades: [] });

    // stop() must close open upgrade socket cleanly without hanging
    await srv.stop();
    runningServers.pop();

    // 3. auditExternalServices ignores RFC 2606 TLDs and *.meta.ts(x) / *.stories.ts(x) fixtures
    const filterDir = makeTempDir("vs-emu-rfc2606-");
    fs.mkdirSync(path.join(filterDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(filterDir, "src", "urls.ts"),
      [
        'export const a = "https://spec.invalid/docs";',
        'export const b = "https://foo.example/api";',
        'export const c = "https://bar.test/v1";',
        'export const d = "https://sub.localhost/health";',
        'export const real = "https://api.cerebras.ai/v1/chat/completions";',
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(filterDir, "src", "Card.meta.tsx"),
      'export const fixtureUrl = "https://api.stripe.com/v1/charges";\n',
    );
    fs.writeFileSync(
      path.join(filterDir, "src", "Card.stories.tsx"),
      'export const storyUrl = "https://api.openai.com/v1/models";\n',
    );
    const filteredAudit = auditExternalServices(filterDir);
    expect(filteredAudit.uncovered.map((s) => s.service)).toEqual(["cerebras"]);
  });

  it("supports aliases, baseUrlEnvs, ignoredServices, ignoredFiles, and excludes packages/mock-services/src and emulators", () => {
    const root = makeTempDir("vs-emu-aliases-");
    fs.mkdirSync(path.join(root, "apps", "app", "src"), { recursive: true });
    fs.mkdirSync(path.join(root, "packages", "mock-services", "src", "seeds"), { recursive: true });
    fs.mkdirSync(path.join(root, "emulators"), { recursive: true });

    fs.writeFileSync(
      path.join(root, "apps", "app", "src", "clients.ts"),
      [
        'export const yelpApi = process.env.YELP_API_BASE_URL ?? "https://api.yelp.com/v3";',
        'export const yelpMcp = process.env.YELP_MCP_API_KEY;',
        'export const surplus = process.env.DEFAULT_SURPLUS_BASE_URL ?? "https://api.surplusintelligence.ai/v1";',
        'export const deeplink = "https://chatgpt.com/?q=hello";',
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(root, "apps", "app", "src", "city-registry.ts"),
      'export const vendor = "https://www.staticvendor.org";\n',
    );
    fs.writeFileSync(
      path.join(root, "packages", "mock-services", "src", "seeds", "jobs.ts"),
      'export const seed = "https://www.mockseedonly.io/job/1";\n',
    );
    fs.writeFileSync(
      path.join(root, "emulators", "yelp.ts"),
      'export const emu = "https://www.emulatordironly.io/v1";\n',
    );

    const before = auditExternalServices(root);
    expect(before.ok).toBe(false);
    const beforeSlugs = before.uncovered.map((s) => s.service).sort();
    expect(beforeSlugs).not.toContain("mockseedonly");
    expect(beforeSlugs).not.toContain("emulatordironly");
    expect(beforeSlugs).toEqual([
      "chatgpt",
      "default-surplus",
      "staticvendor",
      "surplusintelligence",
      "yelp",
      "yelp-api",
      "yelp-mcp",
    ]);

    const hash = computeContractHash(root, ["emulators/yelp.ts"]);
    saveManifest(root, {
      version: 1,
      entries: [
        {
          service: "venues",
          kind: "maps",
          provider: "vibestack-custom",
          baseUrlEnv: "YELP_API_BASE_URL",
          baseUrlEnvs: ["YELP_MCP_API_KEY"],
          aliases: ["yelp"],
          files: ["emulators/yelp.ts"],
          status: "unverified",
          contractHash: hash,
        },
        {
          service: "llm",
          kind: "llm",
          provider: "vibestack-custom",
          baseUrlEnv: "SURPLUS_BASE_URL",
          baseUrlEnvs: ["DEFAULT_SURPLUS_BASE_URL"],
          aliases: ["surplusintelligence"],
          files: ["emulators/yelp.ts"],
          status: "unverified",
          contractHash: hash,
        },
      ],
      ignoredServices: ["chatgpt"],
      ignoredFiles: ["apps/app/src/city-registry.ts"],
    });

    const loaded = readManifest(root);
    expect(loaded.ignoredServices).toEqual(["chatgpt"]);
    expect(loaded.ignoredFiles).toEqual(["apps/app/src/city-registry.ts"]);
    expect(loaded.entries.find((e) => e.service === "venues")?.aliases).toEqual(["yelp"]);
    expect(loaded.entries.find((e) => e.service === "venues")?.baseUrlEnvs).toEqual(["YELP_MCP_API_KEY"]);

    const updated = upsertManifestEntry(loaded, {
      service: "extra",
      kind: "http",
      provider: "vibestack-custom",
      baseUrlEnv: "EXTRA_BASE_URL",
      files: ["emulators/yelp.ts"],
      status: "unverified",
      contractHash: hash,
    });
    expect(updated.ignoredServices).toEqual(["chatgpt"]);
    expect(updated.ignoredFiles).toEqual(["apps/app/src/city-registry.ts"]);

    const st = manifestStatus(root);
    expect(st.summary).toEqual({ total: 2, verified: 0, unverified: 2, stale: 0 });

    const after = auditExternalServices(root);
    expect(after.ok).toBe(true);
    expect(after.uncovered).toHaveLength(0);
    expect(after.covered.map((s) => s.service).sort()).toEqual([
      "default-surplus",
      "surplusintelligence",
      "yelp",
      "yelp-api",
      "yelp-mcp",
    ]);
  });

  it("hardens envVars, template hostnames, deploy scanning, unverified missingFiles, empty-files verify refusal, and empty-array diff rejection", async () => {
    const root = makeTempDir("vs-emu-hardening-");
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.mkdirSync(path.join(root, "deploy", "backend"), { recursive: true });
    fs.mkdirSync(path.join(root, "emulators"), { recursive: true });

    fs.writeFileSync(
      path.join(root, "src", "urls.ts"),
      [
        "const BRAND = { ntwrk: 'ntwrk.party' };",
        "export const dynamicHost = `https://ops.${BRAND.ntwrk}/health`;",
        "export const pathParam = `https://api.stripe.com/v1/customers/${'cus_1'}`;",
        "export const secret = process.env.STRIPE_SECRET_KEY;",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(root, "deploy", "backend", "ops.ts"),
      'export const hook = "https://api.linear.app/graphql";\n',
    );
    fs.writeFileSync(
      path.join(root, "deploy", "backend", "ops.test.ts"),
      'export const testOnly = "https://api.onlyintest.io/v1";\n',
    );
    fs.writeFileSync(path.join(root, "emulators", "stripe.ts"), "export const s = 1;\n");

    const before = auditExternalServices(root);
    const uncovered = before.uncovered.map((s) => s.service).sort();
    expect(uncovered).toEqual(["linear", "stripe"]);
    expect(uncovered).not.toContain("ops");
    expect(uncovered).not.toContain("onlyintest");

    const stripeHash = computeContractHash(root, ["emulators/stripe.ts"]);
    saveManifest(root, {
      version: 1,
      entries: [
        {
          service: "stripe",
          kind: "http",
          provider: "vibestack-custom",
          baseUrlEnv: "MOCK_SERVICES_URL",
          envVars: ["STRIPE_SECRET_KEY"],
          files: ["emulators/stripe.ts"],
          status: "unverified",
          contractHash: stripeHash,
        },
        {
          service: "linear",
          kind: "http",
          provider: "vibestack-custom",
          baseUrlEnv: "LINEAR_BASE_URL",
          files: ["emulators/missing-linear.ts"],
          status: "unverified",
          contractHash: "",
        },
      ],
      notes: "test manifest notes",
    });

    const loaded = readManifest(root);
    expect(loaded.notes).toBe("test manifest notes");
    expect(loaded.entries.find((e) => e.service === "stripe")?.envVars).toEqual(["STRIPE_SECRET_KEY"]);

    const auditAfter = auditExternalServices(root);
    expect(auditAfter.ok).toBe(true);

    const status = manifestStatus(root);
    const linearEntry = status.entries.find((e) => e.service === "linear")!;
    expect(linearEntry.missingFiles).toEqual(["emulators/missing-linear.ts"]);
    expect(linearEntry.effectiveStatus).toBe("stale");
    expect(linearEntry.reason).toContain("missing emulator files");

    const diffEmptyActual = diffShapes(
      extractShape({ items: [{ id: "1", title: "a" }] }),
      extractShape({ items: [] }),
    );
    expect(diffEmptyActual.ok).toBe(false);
    expect(diffEmptyActual.issues[0]?.path).toBe("$.items");

    const diffEmptyExpected = diffShapes(
      extractShape({ items: [] }),
      extractShape({ items: [{ id: "1" }] }),
    );
    expect(diffEmptyExpected.ok).toBe(true);

    const srv = await createEmulatorServer<Record<string, never>>({
      createInitial: () => ({}),
      onRequest: (_req, res) => {
        sendJson(res, 200, { ok: true });
      },
    });
    runningServers.push(srv);

    const cap = await captureExchange({ url: `${srv.origin}/ping` });
    const capFile = path.join(root, "emulators", "captures", "unreg.json");
    fs.mkdirSync(path.dirname(capFile), { recursive: true });
    fs.writeFileSync(capFile, JSON.stringify(cap, null, 2));

    const outLines: string[] = [];
    const errLines: string[] = [];
    const code = await runEmulateCommand(
      ["verify", "--service", "unregistered", "--capture", "emulators/captures/unreg.json", "--emulator-url", srv.origin, "--json"],
      root,
      { stdout: (l) => outLines.push(l), stderr: (l) => errLines.push(l) },
    );
    expect(code).toBe(1);
    expect(outLines.join("\n")).toContain("without registered emulator files");
    expect(readManifest(root).entries.find((e) => e.service === "unregistered")).toBeUndefined();
  });
});
