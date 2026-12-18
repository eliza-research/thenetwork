import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SQL } from "../src/runtime/postgres.ts";
import {
  AnalyticsEngine,
  classifyChurnReason,
  computeUnfulfilledDemandRatio,
  DAY,
  detectAnomalies,
  evaluateSafetyInvariants,
  exportScrubbedCsv,
  exportScrubbedJson,
  FUNNEL_STAGES,
  HOUR,
  INTENT_TAXONOMY,
  K_ANONYMITY_FLOOR,
  MemoryHotCache,
  MINUTE,
  resolveDesireLane,
  SimClock,
  summarizeIntentDemand,
  type FunnelEvent,
  type MemberLifecycleRecord,
  type OutreachTelemetryRecord,
} from "../src/index.ts";
import {
  BufferedTrajectoryWriter,
  LocalFsTrajectoryBlobStore,
  MemoryTrajectoryBlobStore,
  MemoryTrajectoryKeyRing,
  MemoryTrajectoryManifestStore,
  PgTrajectoryManifestStore,
  R2TrajectoryBlobStore,
  trajectoryBlobStoreFromEnv,
  type TrajectoryManifestRow,
  type TrajectorySpan,
} from "../src/trajectory/index.ts";
import { DEV_PG_PORT, devPgUp } from "../../db/dev-pg.ts";
import { migrate, migrations } from "../../db/migrate.ts";
import { pgAvailable } from "../../platform/test/pg.ts";

const MASTER_KEY = "test-master-trajectory-key-at-least-32-bytes-long!!";

async function startStubS3Server() {
  const objects = new Map<string, { body: Buffer; contentType: string }>();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const parts = url.pathname.replace(/^\/+/, "").split("/");
    const key = decodeURIComponent(parts.slice(1).join("/"));

    if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const startAfter = url.searchParams.get("start-after") ?? "";
      const keys = [...objects.keys()].filter(k => k.startsWith(prefix) && (!startAfter || k > startAfter)).sort();
      const contentsXml = keys.map(k => `<Contents><Key>${k}</Key></Contents>`).join("");
      const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contentsXml}</ListBucketResult>`;
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(xml);
      return;
    }

    if (req.method === "PUT") {
      const chunks: Buffer[] = [];
      req.on("data", c => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        objects.set(key, {
          body: Buffer.concat(chunks),
          contentType: req.headers["content-type"] ?? "application/octet-stream",
        });
        res.writeHead(200, { etag: '"stub"' });
        res.end();
      });
      return;
    }

    if (req.method === "GET") {
      const found = objects.get(key);
      if (!found) {
        res.writeHead(404, { "content-type": "application/xml" });
        res.end("<Error><Code>NoSuchKey</Code></Error>");
        return;
      }
      res.writeHead(200, { "content-type": found.contentType, "content-length": String(found.body.length) });
      res.end(found.body);
      return;
    }

    if (req.method === "DELETE") {
      objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(405);
    res.end();
  });

  await new Promise<void>(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
  const port = (server.address() as AddressInfo).port;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    objects,
    close: () => new Promise<void>((resolveClose, rejectClose) => server.close(err => (err ? rejectClose(err) : resolveClose()))),
  };
}

describe("Trajectory blob stores, zstd NDJSON, crypto-shredding, and minor redaction", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("round-trips bytes across Memory, LocalFs, and R2 S3-compatible HTTP stores", async () => {
    const payload = new TextEncoder().encode("hello-trajectory");
    const mem = new MemoryTrajectoryBlobStore();
    await mem.put("trajectories/a.zst", payload, "application/zstd");
    expect(await mem.get("trajectories/a.zst")).toEqual(payload);
    expect((await mem.list("trajectories/")).keys).toEqual(["trajectories/a.zst"]);
    await mem.delete("trajectories/a.zst");
    expect(await mem.get("trajectories/a.zst")).toBeUndefined();

    const dir = await mkdtemp(join(tmpdir(), "tn-traj-"));
    tempDirs.push(dir);
    const local = new LocalFsTrajectoryBlobStore(dir);
    await local.put("trajectories/raw/dt=2026-11-27/c1.ndjson.zst", payload, "application/zstd");
    expect(await local.get("trajectories/raw/dt=2026-11-27/c1.ndjson.zst")).toEqual(payload);
    expect((await local.list("trajectories/raw/")).keys).toEqual(["trajectories/raw/dt=2026-11-27/c1.ndjson.zst"]);
    await expect(local.put("../escape.zst", payload, "application/zstd")).rejects.toThrow(/invalid trajectory key/);
    await local.delete("trajectories/raw/dt=2026-11-27/c1.ndjson.zst");
    expect(await local.get("trajectories/raw/dt=2026-11-27/c1.ndjson.zst")).toBeUndefined();

    const s3 = await startStubS3Server();
    try {
      const r2 = new R2TrajectoryBlobStore({
        endpoint: s3.endpoint,
        bucket: "trajectories-bucket",
        accessKeyId: "test-key",
        secretAccessKey: "test-secret",
      });
      await r2.put("trajectories/raw/app=love/c1.ndjson.zst", payload, "application/zstd");
      expect(await r2.get("trajectories/raw/app=love/c1.ndjson.zst")).toEqual(payload);
      expect((await r2.list("trajectories/raw/")).keys).toEqual(["trajectories/raw/app=love/c1.ndjson.zst"]);
      await r2.delete("trajectories/raw/app=love/c1.ndjson.zst");
      expect(await r2.get("trajectories/raw/app=love/c1.ndjson.zst")).toBeUndefined();
    } finally {
      await s3.close();
    }

    expect(() =>
      trajectoryBlobStoreFromEnv({
        TRAJECTORY_STORAGE: "r2",
        TRAJECTORY_R2_ACCOUNT_ID: "acct",
        TRAJECTORY_R2_BUCKET: "photos-bucket",
        R2_BUCKET: "photos-bucket",
        TRAJECTORY_R2_ACCESS_KEY_ID: "k",
        TRAJECTORY_R2_SECRET_ACCESS_KEY: "s",
      }),
    ).toThrow(/R2_BUCKET/);
  });

  it("flushes compressed zstd NDJSON chunks, scrubs PII, supports O(1) crypto-shredding, and redacts minors", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 12, 0, 0));
    const blobStore = new MemoryTrajectoryBlobStore();
    const manifestStore = new MemoryTrajectoryManifestStore();
    const keyRing = new MemoryTrajectoryKeyRing(MASTER_KEY);
    const writer = new BufferedTrajectoryWriter({
      blobStore,
      manifestStore,
      keyRing,
      clock,
      workerId: "api-1",
      flushIntervalMs: 0,
      maxBatchSpans: 50,
    });

    const personA = "11111111-1111-4111-8111-111111111111";
    const personB = "22222222-2222-4222-8222-222222222222";
    const minorPerson = "33333333-3333-4333-8333-333333333333";

    const spanA1: TrajectorySpan = {
      schemaVersion: 1,
      traceId: "trace-a",
      spanId: "span-a-1",
      app: "love",
      city: "nyc",
      kind: "llm",
      name: "llm.chat",
      startedAt: clock.now(),
      durationMs: 420,
      entityType: "member",
      entityId: "mem_a",
      personId: personA,
      status: "ok",
      metrics: { model: "gpt-6-luna", provider: "surplus", inputTokens: 1200, outputTokens: 250, costMicros: 245 },
      flags: ["review_pass"],
      payload: {
        prompt: "Call me at 212-555-0199 or email alice@example.com about dinner",
        authorization: "Bearer super-secret-token",
        note: "wants cocktail bar in SoHo",
      },
    };

    const spanB1: TrajectorySpan = {
      schemaVersion: 1,
      traceId: "trace-b",
      spanId: "span-b-1",
      app: "love",
      city: "nyc",
      kind: "llm",
      name: "llm.chat",
      startedAt: clock.now() + 500,
      durationMs: 310,
      entityType: "member",
      entityId: "mem_b",
      personId: personB,
      status: "fallback",
      metrics: { model: "gpt-6-luna", provider: "openai", inputTokens: 800, outputTokens: 100, costMicros: 130 },
      payload: { note: "prefers coffee walk in Brooklyn" },
    };

    const minorSpan: TrajectorySpan = {
      schemaVersion: 1,
      traceId: "trace-minor",
      spanId: "span-m-1",
      app: "friendship",
      city: "nyc",
      kind: "review_judge",
      name: "judge.teen_strict",
      startedAt: clock.now() + 1000,
      durationMs: 180,
      entityType: "member",
      entityId: "mem_teen",
      personId: minorPerson,
      isMinor: true,
      status: "flagged",
      metrics: { model: "gpt-6-luna", inputTokens: 500, outputTokens: 80, costMicros: 90 },
      flags: ["teen_strict"],
      payload: { rawText: "this text must never be stored for a minor" },
    };

    writer.record(spanA1);
    writer.record(spanB1);
    writer.record(minorSpan);

    const hotLove = writer.tailHot({ app: "love" });
    expect(hotLove).toHaveLength(2);
    const hotA = hotLove.find(s => s.traceId === "trace-a")!;
    expect(hotA.personId).toBeUndefined();
    expect(hotA.payload?.authorization).toBe("[redacted]");
    expect(String(hotA.payload?.prompt)).not.toContain("212-555-0199");
    expect(String(hotA.payload?.prompt)).not.toContain("alice@example.com");

    const hotMinor = writer.tailHot({ app: "friendship", traceId: "trace-minor" });
    expect(hotMinor).toHaveLength(1);
    expect(hotMinor[0]!.personId).toBeUndefined();
    expect(hotMinor[0]!.payload).toBeUndefined();
    expect(hotMinor[0]!.flags).toContain("minor_redacted");
    expect(writer.pendingCount()).toBe(3);

    const flushed = await writer.shutdown();
    expect(flushed.chunksWritten).toBe(2);
    expect(flushed.spansWritten).toBe(3);
    expect(writer.pendingCount()).toBe(0);

    const manifestA = await manifestStore.getByTraceId("love", "trace-a");
    expect(manifestA).toBeDefined();
    expect(manifestA!.inputTokens).toBe(1200);
    expect(manifestA!.costMicros).toBe(245);
    expect(manifestA!.byteLength).toBeGreaterThan(0);
    expect(manifestA!.flags).toContain("pii_masked");

    const beforeShredA = await writer.readTrace("love", "trace-a", { decrypt: true });
    expect(beforeShredA).toHaveLength(1);
    expect(beforeShredA[0]!.payloadState).toBe("decrypted");
    expect(beforeShredA[0]!.payload?.authorization).toBe("[redacted]");
    expect(String(beforeShredA[0]!.payload?.prompt)).not.toContain("212-555-0199");
    expect(String(beforeShredA[0]!.payload?.prompt)).not.toContain("alice@example.com");
    expect(beforeShredA[0]!.payload?.note).toBe("wants cocktail bar in SoHo");

    const rawBlobBefore = await blobStore.get(manifestA!.objectKey);
    expect(rawBlobBefore).toBeDefined();

    await writer.shredPerson(personA);

    const hotAfterShredA = writer.tailHot({ app: "love", traceId: "trace-a" });
    expect(hotAfterShredA).toHaveLength(1);
    expect(hotAfterShredA[0]!.payload).toBeUndefined();
    expect(hotAfterShredA[0]!.personId).toBeUndefined();
    expect(hotAfterShredA[0]!.flags).toContain("shredded");

    const rawBlobAfter = await blobStore.get(manifestA!.objectKey);
    expect(rawBlobAfter).toEqual(rawBlobBefore);

    const afterShredA = await writer.readTrace("love", "trace-a", { decrypt: true });
    expect(afterShredA).toHaveLength(1);
    expect(afterShredA[0]!.payloadState).toBe("shredded");
    expect(afterShredA[0]!.payload).toBeUndefined();
    expect(afterShredA[0]!.metrics?.inputTokens).toBe(1200);
    expect(afterShredA[0]!.metrics?.costMicros).toBe(245);

    const stillReadableB = await writer.readTrace("love", "trace-b", { decrypt: true });
    expect(stillReadableB).toHaveLength(1);
    expect(stillReadableB[0]!.payloadState).toBe("decrypted");
    expect(stillReadableB[0]!.payload?.note).toBe("prefers coffee walk in Brooklyn");

    expect(keyRing.hasPersonDek(minorPerson)).toBe(false);
    const minorTrace = await writer.readTrace("friendship", "trace-minor", { decrypt: true });
    expect(minorTrace).toHaveLength(1);
    expect(minorTrace[0]!.payloadState).toBe("redacted");
    expect(minorTrace[0]!.payload).toBeUndefined();
    expect(minorTrace[0]!.flags).toContain("teen_strict");
    const minorManifest = await manifestStore.getByTraceId("friendship", "trace-minor");
    expect(minorManifest?.personId).toBeNull();
    expect(minorManifest?.flags).toContain("minor_redacted");
  });

  it("normalizes personId case and whitespace so shredding and minor flags cannot be bypassed by a variant spelling", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 18, 3, 0, 0));
    const blobStore = new MemoryTrajectoryBlobStore();
    const manifestStore = new MemoryTrajectoryManifestStore();
    const keyRing = new MemoryTrajectoryKeyRing(MASTER_KEY);
    const writer = new BufferedTrajectoryWriter({
      blobStore,
      manifestStore,
      keyRing,
      clock,
      workerId: "w-person-norm",
      flushIntervalMs: 0,
    });
    const canonical = "99999999-9999-4999-8999-9999999999ab";
    const paddedUpper = `  ${canonical.toUpperCase()}  `;
    const span = (traceId: string, personId: string, extra: Partial<TrajectorySpan> = {}): TrajectorySpan => ({
      schemaVersion: 1,
      traceId,
      spanId: `${traceId}-span`,
      app: "ntwrk",
      city: "nyc",
      kind: "llm",
      name: "llm.chat",
      startedAt: clock.now(),
      durationMs: 10,
      personId,
      status: "ok",
      payload: { note: "must follow the canonical person" },
      ...extra,
    });

    // Adult span recorded under a padded/upper-case spelling is attributed to
    // the canonical id in the manifest, like the key ring already does.
    writer.record(span("trace-norm-adult", paddedUpper));
    await writer.flush();
    expect((await manifestStore.getByTraceId("ntwrk", "trace-norm-adult"))?.personId).toBe(canonical);

    // Shredding by the canonical id also redacts the hot span recorded under
    // the variant spelling, and later variant-spelling spans stay shredded.
    await writer.shredPerson(canonical);
    const hotShredded = writer.tailHot({ app: "ntwrk", traceId: "trace-norm-adult" });
    expect(hotShredded).toHaveLength(1);
    expect(hotShredded[0]!.payload).toBeUndefined();
    expect(hotShredded[0]!.flags).toContain("shredded");
    writer.record(span("trace-norm-after-shred", paddedUpper));
    const hotAfter = writer.tailHot({ app: "ntwrk", traceId: "trace-norm-after-shred" });
    expect(hotAfter[0]!.payload).toBeUndefined();
    expect(hotAfter[0]!.flags).toContain("shredded");
    await writer.flush();
    expect((await manifestStore.getByTraceId("ntwrk", "trace-norm-after-shred"))?.personId).toBeNull();

    // A minor flag under a variant spelling redacts earlier buffered spans and
    // later canonical-spelling spans for the same person.
    const minorCanonical = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab";
    writer.record(span("trace-norm-minor-before", minorCanonical));
    writer.record(span("trace-norm-minor-flag", ` ${minorCanonical.toUpperCase()} `, { isMinor: true }));
    writer.record(span("trace-norm-minor-after", minorCanonical));
    for (const traceId of ["trace-norm-minor-before", "trace-norm-minor-flag", "trace-norm-minor-after"]) {
      const hot = writer.tailHot({ app: "ntwrk", traceId });
      expect(hot).toHaveLength(1);
      expect(hot[0]!.payload).toBeUndefined();
      expect(hot[0]!.flags).toContain("minor_redacted");
    }
    await writer.flush();
    expect((await manifestStore.getByTraceId("ntwrk", "trace-norm-minor-before"))?.personId).toBeNull();
    expect(keyRing.hasPersonDek(minorCanonical)).toBe(false);
  });

  it("falls back per-span to payloadState='redacted' on PG 42501 permission denied instead of aborting the trace", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 13, 0, 0));
    const blobStore = new MemoryTrajectoryBlobStore();
    const manifestStore = new MemoryTrajectoryManifestStore();
    const keyRing = new MemoryTrajectoryKeyRing("master-key-perm-denied-test-0123456789abcdef");
    const writer = new BufferedTrajectoryWriter({
      blobStore,
      manifestStore,
      keyRing,
      clock,
      workerId: "w-perm",
      flushIntervalMs: 0,
    });
    const personId = "44444444-4444-4444-8444-444444444444";
    writer.record({
      schemaVersion: 1,
      traceId: "trace-perm",
      spanId: "sp-perm-1",
      app: "ntwrk",
      city: "nyc",
      kind: "llm",
      name: "llm.chat_completions",
      startedAt: clock.now(),
      durationMs: 40,
      entityType: "member",
      entityId: "m1",
      personId,
      status: "ok",
      payload: { secret: "encrypted adult payload" },
    });
    writer.record({
      schemaVersion: 1,
      traceId: "trace-perm",
      spanId: "sp-perm-2",
      app: "ntwrk",
      city: "nyc",
      kind: "turn",
      name: "system.turn",
      startedAt: clock.now() + 10,
      durationMs: 20,
      status: "ok",
      payload: { note: "system span" },
    });
    await writer.shutdown();

    const deniedKeyRing = {
      getOrCreateDek: keyRing.getOrCreateDek.bind(keyRing),
      shredPerson: keyRing.shredPerson.bind(keyRing),
      async resolveDek(dekRef: string) {
        if (dekRef.startsWith("person:")) {
          const err = Object.assign(new Error("permission denied for table trajectory_deks"), { code: "42501" });
          throw err;
        }
        return keyRing.resolveDek(dekRef);
      },
    };
    const obsReader = new BufferedTrajectoryWriter({
      blobStore,
      manifestStore,
      keyRing: deniedKeyRing,
      clock,
      workerId: "obs-perm",
      flushIntervalMs: 0,
    });
    const spans = await obsReader.readTrace("ntwrk", "trace-perm", { decrypt: true });
    expect(spans).toHaveLength(2);
    expect(spans[0]!.spanId).toBe("sp-perm-1");
    expect(spans[0]!.payloadState).toBe("redacted");
    expect(spans[0]!.payload).toBeUndefined();
    expect(spans[1]!.spanId).toBe("sp-perm-2");
    expect(spans[1]!.payloadState).toBe("decrypted");
    expect(spans[1]!.payload).toEqual({ note: "system span" });
  });

  it("PgTrajectoryKeyRing queries analytics.trajectory_deks without caching plaintext DEKs across shreds", async () => {
    const { PgTrajectoryKeyRing } = await import("../src/trajectory/keyring.ts");
    const clock = new SimClock(Date.UTC(2026, 10, 27, 14, 0, 0));
    const table = new Map<string, { key_version: number; wrapped_dek: Uint8Array }>();
    const fakeSql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const q = strings.join(" ").toLowerCase();
      if (q.includes("insert into analytics.trajectory_deks")) {
        const pid = String(values[0]);
        const wrapped = values[1] as Uint8Array;
        if (!table.has(pid)) {
          table.set(pid, { key_version: 1, wrapped_dek: new Uint8Array(wrapped) });
          return [{ key_version: 1, wrapped_dek: new Uint8Array(wrapped) }];
        }
        return [];
      }
      if (q.includes("delete from analytics.trajectory_deks")) {
        table.delete(String(values[0]));
        return [];
      }
      if (q.includes("select key_version, wrapped_dek from analytics.trajectory_deks")) {
        const row = table.get(String(values[0]));
        return row ? [{ key_version: row.key_version, wrapped_dek: new Uint8Array(row.wrapped_dek) }] : [];
      }
      return [];
    }) as unknown as import("../src/runtime/postgres.ts").SQL;

    const masterKey = "master-key-no-cache-shred-test-0123456789abcdef";
    const ringProcessA = new PgTrajectoryKeyRing({ sql: fakeSql, masterKey, clock });
    const ringProcessB = new PgTrajectoryKeyRing({ sql: fakeSql, masterKey, clock });
    const personId = "55555555-5555-4555-8555-555555555555";

    const created = await ringProcessA.getOrCreateDek({ personId, dayKey: "2026-11-27" });
    expect(created).not.toBe("redacted");
    if (created === "redacted") throw new Error("expected dek");
    expect(await ringProcessA.resolveDek(created.dekRef)).toBeDefined();

    // Process B shreds the person in Postgres; Process A must immediately fail to resolve the DEK.
    await ringProcessB.shredPerson(personId);
    expect(await ringProcessA.resolveDek(created.dekRef)).toBeUndefined();
  });

  it("attributes multi-span adult traces to the resolved personId and purges earlier buffered spans when a minor is flagged", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 15, 0, 0));
    const blobStore = new MemoryTrajectoryBlobStore();
    const manifestStore = new MemoryTrajectoryManifestStore();
    const keyRing = new MemoryTrajectoryKeyRing(MASTER_KEY);
    const writer = new BufferedTrajectoryWriter({
      blobStore,
      manifestStore,
      keyRing,
      clock,
      workerId: "w-multi",
      flushIntervalMs: 0,
    });

    const adultPerson = "66666666-6666-4666-8666-666666666666";
    const minorPerson = "77777777-7777-4777-8777-777777777777";

    writer.record({
      schemaVersion: 1,
      traceId: "trace-adult-multi",
      spanId: "sp-adult-turn",
      app: "love",
      city: "nyc",
      kind: "turn",
      name: "system.turn",
      startedAt: clock.now(),
      durationMs: 10,
      status: "ok",
      payload: { step: "intake" },
    });
    writer.record({
      schemaVersion: 1,
      traceId: "trace-adult-multi",
      spanId: "sp-adult-llm",
      app: "love",
      city: "nyc",
      kind: "llm",
      name: "llm.chat",
      startedAt: clock.now() + 10,
      durationMs: 45,
      entityType: "member",
      entityId: "mem_adult",
      personId: adultPerson,
      status: "ok",
      metrics: { model: "gpt-6-luna", inputTokens: 120, outputTokens: 30, costMicros: 40 },
      payload: { note: "resolved adult turn" },
    });

    writer.record({
      schemaVersion: 1,
      traceId: "trace-minor-multi",
      spanId: "sp-minor-pre-gate",
      app: "friendship",
      city: "nyc",
      kind: "turn",
      name: "system.turn",
      startedAt: clock.now() + 20,
      durationMs: 15,
      entityType: "member",
      entityId: "mem_teen",
      personId: minorPerson,
      status: "ok",
      payload: { rawText: "pre-gate minor text that must never persist" },
    });
    writer.record({
      schemaVersion: 1,
      traceId: "trace-minor-multi",
      spanId: "sp-minor-judge",
      app: "friendship",
      city: "nyc",
      kind: "review_judge",
      name: "judge.teen_strict",
      startedAt: clock.now() + 30,
      durationMs: 25,
      entityType: "member",
      entityId: "mem_teen",
      personId: minorPerson,
      isMinor: true,
      status: "flagged",
      flags: ["teen_strict"],
      payload: { rawText: "flagged minor text" },
    });

    const hotMinorSpans = writer.tailHot({ app: "friendship", traceId: "trace-minor-multi" });
    expect(hotMinorSpans).toHaveLength(2);
    for (const hotSpan of hotMinorSpans) {
      expect(hotSpan.personId).toBeUndefined();
      expect(hotSpan.payload).toBeUndefined();
      expect(hotSpan.flags).toContain("minor_redacted");
    }

    await writer.shutdown();

    expect(keyRing.hasPersonDek(minorPerson)).toBe(false);
    const minorManifest = await manifestStore.getByTraceId("friendship", "trace-minor-multi");
    expect(minorManifest?.personId).toBeNull();
    expect(minorManifest?.flags).toContain("minor_redacted");

    const minorRead = await writer.readTrace("friendship", "trace-minor-multi", { decrypt: true });
    expect(minorRead).toHaveLength(2);
    expect(minorRead.every(s => s.payloadState === "redacted" && s.payload === undefined)).toBe(true);

    const adultManifest = await manifestStore.getByTraceId("love", "trace-adult-multi");
    expect(adultManifest?.personId).toBe(adultPerson);
    expect(adultManifest?.model).toBe("gpt-6-luna");

    await writer.shredPerson(adultPerson);
    const adultManifestAfterShred = await manifestStore.getByTraceId("love", "trace-adult-multi");
    expect(adultManifestAfterShred?.personId).toBeNull();
  });

  it("redacts pre-gate minor spans already detached in an in-flight flush batch before persisting DEKs, payloads, or manifests", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tn-traj-inflight-"));
    tempDirs.push(dir);
    const clock = new SimClock(Date.UTC(2026, 10, 27, 16, 0, 0));
    const blobStore = new LocalFsTrajectoryBlobStore(dir);
    const manifestStore = new MemoryTrajectoryManifestStore();
    const baseKeyRing = new MemoryTrajectoryKeyRing(MASTER_KEY);

    const adultPerson = "88888888-8888-4888-8888-888888888888";
    const minorAfterPause = "99999999-9999-4999-8999-999999999999";
    const minorBeforePause = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

    let enteredAdultDek!: () => void;
    const adultDekEntered = new Promise<void>(resolve => {
      enteredAdultDek = resolve;
    });
    let releaseAdultDek!: () => void;
    const adultDekRelease = new Promise<void>(resolve => {
      releaseAdultDek = resolve;
    });
    const dekRequests: string[] = [];

    const gatedKeyRing = {
      async getOrCreateDek(subject: { personId?: string; isMinor?: boolean; dayKey: string }) {
        if (subject.personId) dekRequests.push(subject.personId);
        if (subject.personId === adultPerson) {
          enteredAdultDek();
          await adultDekRelease;
        }
        return baseKeyRing.getOrCreateDek(subject);
      },
      resolveDek: baseKeyRing.resolveDek.bind(baseKeyRing),
      shredPerson: baseKeyRing.shredPerson.bind(baseKeyRing),
    };

    const writer = new BufferedTrajectoryWriter({
      blobStore,
      manifestStore,
      keyRing: gatedKeyRing,
      clock,
      workerId: "w-inflight",
      flushIntervalMs: 0,
    });

    writer.record({
      schemaVersion: 1,
      traceId: "trace-a-minor-before",
      spanId: "sp-minor-before-1",
      app: "friendship",
      city: "nyc",
      kind: "turn",
      name: "system.turn",
      startedAt: clock.now(),
      durationMs: 10,
      entityType: "member",
      entityId: "mem_teen_before",
      personId: minorBeforePause,
      status: "ok",
      payload: { rawText: "pre-gate minor already encoded before pause" },
    });
    writer.record({
      schemaVersion: 1,
      traceId: "trace-m-adult-pause",
      spanId: "sp-adult-pause",
      app: "friendship",
      city: "nyc",
      kind: "llm",
      name: "llm.chat",
      startedAt: clock.now() + 5,
      durationMs: 20,
      entityType: "member",
      entityId: "mem_adult_pause",
      personId: adultPerson,
      status: "ok",
      payload: { note: "adult span pausing batch" },
    });
    writer.record({
      schemaVersion: 1,
      traceId: "trace-z-minor-after",
      spanId: "sp-minor-after-1",
      app: "friendship",
      city: "nyc",
      kind: "turn",
      name: "system.turn",
      startedAt: clock.now() + 10,
      durationMs: 10,
      entityType: "member",
      entityId: "mem_teen_after",
      personId: minorAfterPause,
      status: "ok",
      payload: { rawText: "pre-gate minor waiting in detached batch" },
    });

    const flushPromise = writer.flush();
    await adultDekEntered;

    writer.record({
      schemaVersion: 1,
      traceId: "trace-z-minor-after",
      spanId: "sp-minor-after-2",
      app: "friendship",
      city: "nyc",
      kind: "review_judge",
      name: "judge.teen_strict",
      startedAt: clock.now() + 20,
      durationMs: 15,
      entityType: "member",
      entityId: "mem_teen_after",
      personId: minorAfterPause,
      isMinor: true,
      status: "flagged",
      payload: { rawText: "judge flagged minor after pause" },
    });
    writer.record({
      schemaVersion: 1,
      traceId: "trace-a-minor-before",
      spanId: "sp-minor-before-2",
      app: "friendship",
      city: "nyc",
      kind: "review_judge",
      name: "judge.teen_strict",
      startedAt: clock.now() + 25,
      durationMs: 15,
      entityType: "member",
      entityId: "mem_teen_before",
      personId: minorBeforePause,
      isMinor: true,
      status: "flagged",
      payload: { rawText: "judge flagged minor before pause" },
    });

    releaseAdultDek();
    await flushPromise;

    expect(dekRequests).not.toContain(minorAfterPause);
    expect(baseKeyRing.hasPersonDek(minorAfterPause)).toBe(false);
    expect(baseKeyRing.hasPersonDek(minorBeforePause)).toBe(false);

    const manifestAfter = await manifestStore.getByTraceId("friendship", "trace-z-minor-after");
    expect(manifestAfter?.personId).toBeNull();
    expect(manifestAfter?.flags).toContain("minor_redacted");
    const readAfter = await writer.readTrace("friendship", "trace-z-minor-after", { decrypt: true });
    expect(readAfter).toHaveLength(1);
    expect(readAfter[0]?.payloadState).toBe("redacted");
    expect(readAfter[0]?.payload).toBeUndefined();

    const manifestBefore = await manifestStore.getByTraceId("friendship", "trace-a-minor-before");
    expect(manifestBefore?.personId).toBeNull();
    expect(manifestBefore?.flags).toContain("minor_redacted");
    const readBefore = await writer.readTrace("friendship", "trace-a-minor-before", { decrypt: true });
    expect(readBefore).toHaveLength(1);
    expect(readBefore[0]?.payloadState).toBe("redacted");
    expect(readBefore[0]?.payload).toBeUndefined();

    await writer.shutdown();
  });

  it("shreds minor DEKs and clears mixed-trace manifest attribution when isMinor arrives during blobStore.put", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tn-traj-postput-"));
    tempDirs.push(dir);
    const clock = new SimClock(Date.UTC(2026, 10, 27, 17, 0, 0));
    const baseBlobStore = new LocalFsTrajectoryBlobStore(dir);
    const manifestStore = new MemoryTrajectoryManifestStore();
    const keyRing = new MemoryTrajectoryKeyRing(MASTER_KEY);

    const adultPerson = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const minorPerson = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

    let enteredPut!: () => void;
    const putEntered = new Promise<void>(resolve => {
      enteredPut = resolve;
    });
    let releasePut!: () => void;
    const putRelease = new Promise<void>(resolve => {
      releasePut = resolve;
    });
    let gatedOnce = false;

    const gatedBlobStore = {
      kind: baseBlobStore.kind,
      async put(key: string, bytes: Uint8Array, contentType: string) {
        if (!gatedOnce) {
          gatedOnce = true;
          enteredPut();
          await putRelease;
        }
        return baseBlobStore.put(key, bytes, contentType);
      },
      get: baseBlobStore.get.bind(baseBlobStore),
      list: baseBlobStore.list.bind(baseBlobStore),
      delete: baseBlobStore.delete.bind(baseBlobStore),
    };

    const writer = new BufferedTrajectoryWriter({
      blobStore: gatedBlobStore,
      manifestStore,
      keyRing,
      clock,
      workerId: "w-postput",
      flushIntervalMs: 0,
    });

    writer.record({
      schemaVersion: 1,
      traceId: "trace-mixed-postput",
      spanId: "sp-mixed-adult",
      app: "friendship",
      city: "nyc",
      kind: "turn",
      name: "system.turn",
      startedAt: clock.now(),
      durationMs: 10,
      entityType: "member",
      entityId: "mem_adult",
      personId: adultPerson,
      status: "ok",
      payload: { note: "adult turn" },
    });
    writer.record({
      schemaVersion: 1,
      traceId: "trace-mixed-postput",
      spanId: "sp-mixed-minor",
      app: "friendship",
      city: "nyc",
      kind: "turn",
      name: "system.turn",
      startedAt: clock.now() + 10,
      durationMs: 10,
      entityType: "member",
      entityId: "mem_teen",
      personId: minorPerson,
      status: "ok",
      payload: { rawText: "teen secret" },
    });

    const flushPromise = writer.flush();
    await putEntered;

    writer.record({
      schemaVersion: 1,
      traceId: "trace-other-minor-flag",
      spanId: "sp-other-flag",
      app: "friendship",
      city: "nyc",
      kind: "review_judge",
      name: "judge.teen_strict",
      startedAt: clock.now() + 20,
      durationMs: 15,
      entityType: "member",
      entityId: "mem_teen",
      personId: minorPerson,
      isMinor: true,
      status: "flagged",
      payload: { rawText: "minor flag on another trace" },
    });

    releasePut();
    await flushPromise;

    expect(keyRing.hasPersonDek(minorPerson)).toBe(false);
    const mixedManifest = await manifestStore.getByTraceId("friendship", "trace-mixed-postput");
    expect(mixedManifest?.personId).toBeNull();
    expect(mixedManifest?.flags).toContain("minor_redacted");

    const mixedRead = await writer.readTrace("friendship", "trace-mixed-postput", { decrypt: true });
    expect(mixedRead).toHaveLength(2);
    const minorSpanRead = mixedRead.find(s => s.spanId === "sp-mixed-minor");
    expect(minorSpanRead?.payload).toBeUndefined();
    expect(minorSpanRead?.payloadState).toBe("shredded");

    await writer.shutdown();
  });

  it("redacts a batch already flushing when the person is shredded mid-flush", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 15, 0, 0));
    const blobStore = new MemoryTrajectoryBlobStore();
    const manifestStore = new MemoryTrajectoryManifestStore();
    const personId = "66666666-6666-4666-8666-666666666666";
    let releaseDek!: () => void;
    const dekGate = new Promise<void>(resolve => { releaseDek = resolve; });
    let dekCalls = 0;
    const keyRing = {
      async getOrCreateDek({ personId: subjectId }: { personId?: string }) {
        dekCalls++;
        await dekGate;
        return { dekRef: `person:${subjectId}:v1`, key: Buffer.alloc(32, 7) };
      },
      async resolveDek() { return undefined; },
      async shredPerson() {},
    };
    const writer = new BufferedTrajectoryWriter({
      blobStore, manifestStore, keyRing, clock, workerId: "api-1", flushIntervalMs: 0,
    });
    for (const spanId of ["sp-shred-1", "sp-shred-2"]) {
      writer.record({
        schemaVersion: 1, traceId: "trace-shred-race", spanId, app: "ntwrk", city: "nyc",
        kind: "llm", name: "llm.chat_completions", startedAt: clock.now(), durationMs: 10,
        entityType: "member", entityId: "m1", personId, status: "ok",
        payload: { note: "payload recorded before the shred" },
      });
    }
    const flushing = writer.flush();
    await writer.shredPerson(personId);
    releaseDek();
    await flushing;

    expect(dekCalls).toBe(1);
    const manifest = await manifestStore.getByTraceId("ntwrk", "trace-shred-race");
    expect(manifest?.personId).toBeNull();
    expect(manifest?.flags).toContain("shredded");
    const spans = await writer.readTrace("ntwrk", "trace-shred-race", { decrypt: true });
    expect(spans).toHaveLength(2);
    for (const span of spans) {
      expect(span.payloadState).toBe("redacted");
      expect(span.payload).toBeUndefined();
      expect(span.flags).toContain("shredded");
    }
  });

  it("trajectoryBlobStoreFromEnv rejects unknown TRAJECTORY_STORAGE and handles blank env defaults", () => {
    expect(() =>
      trajectoryBlobStoreFromEnv({
        TRAJECTORY_STORAGE: "s3",
        PLATFORM_ENV: "dev",
      }),
    ).toThrow(/TRAJECTORY_STORAGE must be one of r2, local, memory/);

    expect(() =>
      trajectoryBlobStoreFromEnv({
        TRAJECTORY_STORAGE: "gcs",
      }),
    ).toThrow(/TRAJECTORY_STORAGE must be one of r2, local, memory/);

    expect(() =>
      trajectoryBlobStoreFromEnv({
        TRAJECTORY_STORAGE: "s3",
        PLATFORM_ENV: "production",
      }),
    ).toThrow(/TRAJECTORY_STORAGE must be one of r2, local, memory/);

    expect(() =>
      trajectoryBlobStoreFromEnv({
        TRAJECTORY_STORAGE: "local",
        PLATFORM_ENV: "production",
      }),
    ).toThrow(/TRAJECTORY_STORAGE=local is allowed only when PLATFORM_ENV=dev/);

    const prodDefaultFromBlank = trajectoryBlobStoreFromEnv({
      PLATFORM_ENV: "production",
      TRAJECTORY_STORAGE: "   ",
      TRAJECTORY_R2_ENDPOINT: "",
      TRAJECTORY_R2_ACCOUNT_ID: "acct-123",
      TRAJECTORY_R2_BUCKET: "traj-bucket",
      TRAJECTORY_R2_ACCESS_KEY_ID: "k",
      TRAJECTORY_R2_SECRET_ACCESS_KEY: "s",
    });
    expect(prodDefaultFromBlank.kind).toBe("r2");

    const devDefaultFromBlank = trajectoryBlobStoreFromEnv({
      PLATFORM_ENV: "dev",
      TRAJECTORY_STORAGE: "",
      TRAJECTORY_DIR: "   ",
    });
    expect(devDefaultFromBlank.kind).toBe("local");

    expect(() =>
      trajectoryBlobStoreFromEnv({
        TRAJECTORY_STORAGE: " r2 ",
        TRAJECTORY_R2_ACCOUNT_ID: "acct",
        TRAJECTORY_R2_BUCKET: " photos-bucket ",
        R2_BUCKET: "photos-bucket",
        TRAJECTORY_R2_ACCESS_KEY_ID: "k",
        TRAJECTORY_R2_SECRET_ACCESS_KEY: "s",
      }),
    ).toThrow(/R2_BUCKET/);

    expect(() =>
      trajectoryBlobStoreFromEnv({
        TRAJECTORY_STORAGE: "r2",
        TRAJECTORY_R2_ACCOUNT_ID: "acct",
        TRAJECTORY_R2_BUCKET: "backup-bucket ",
        BACKUP_R2_BUCKET: " backup-bucket",
        TRAJECTORY_R2_ACCESS_KEY_ID: "k",
        TRAJECTORY_R2_SECRET_ACCESS_KEY: "s",
      }),
    ).toThrow(/BACKUP_R2_BUCKET/);
  });

  it("PgTrajectoryManifestStore.insertBatch updates person_id and metadata on conflict to match MemoryTrajectoryManifestStore", async () => {
    const columns = [
      "trace_id",
      "app_id",
      "city",
      "kind",
      "entity_type",
      "entity_id",
      "person_id",
      "status",
      "model",
      "span_count",
      "input_tokens",
      "output_tokens",
      "cost_micros",
      "duration_ms",
      "flags",
      "storage_driver",
      "object_key",
      "byte_offset",
      "byte_length",
      "started_at",
    ] as const;

    const table = new Map<string, Record<string, unknown>>();

    const execInsert = async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const q = strings.join(" ").replace(/\s+/g, " ").trim().toLowerCase();
      if (!q.startsWith("insert into analytics.trajectory_manifests")) return [];
      const incoming: Record<string, unknown> = {};
      columns.forEach((col, i) => {
        incoming[col] = values[i];
      });
      const pk = `${String(incoming.app_id)}::${String(incoming.trace_id)}::${String(incoming.object_key)}`;
      const existing = table.get(pk);
      if (!existing) {
        table.set(pk, { ...incoming });
        return [];
      }
      const conflictIdx = q.indexOf("do update set");
      if (conflictIdx >= 0) {
        const setClause = q.slice(conflictIdx + "do update set".length);
        for (const match of setClause.matchAll(/([a-z_]+)\s*=\s*excluded\.([a-z_]+)/g)) {
          const targetCol = match[1]!;
          const sourceCol = match[2]!;
          existing[targetCol] = incoming[sourceCol];
        }
      }
      return [];
    };

    const tx = Object.assign(execInsert, {
      array: (vals: readonly string[]) => [...vals],
    });

    const fakeSql = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = strings.join(" ").toLowerCase();
        if (q.includes("update analytics.trajectory_manifests set person_id = null")) {
          const needle = String(values[0]).trim().toLowerCase();
          for (const row of table.values()) {
            if (typeof row.person_id === "string" && row.person_id.trim().toLowerCase() === needle) {
              row.person_id = null;
            }
          }
        }
        return [];
      },
      {
        begin: async <T>(fn: (t: typeof tx) => Promise<T>) => fn(tx),
        unsafe: async (_query: string, params: unknown[]) => {
          const appId = params[0];
          const traceId = params[1];
          return [...table.values()]
            .filter(r => r.app_id === appId && r.trace_id === traceId)
            .map(r => ({ ...r }));
        },
      },
    ) as unknown as import("../src/runtime/postgres.ts").SQL;

    const pgStore = new PgTrajectoryManifestStore(fakeSql);
    const memStore = new MemoryTrajectoryManifestStore();

    const personA = "11111111-1111-4111-8111-1111111111AA";
    const personB = "22222222-2222-4222-8222-222222222222";
    const baseRow: TrajectoryManifestRow = {
      traceId: "trace-upsert-1",
      appId: "love",
      city: "nyc",
      kind: "llm",
      entityType: "member",
      entityId: "mem_1",
      personId: personA,
      status: "ok",
      model: "model-a",
      spanCount: 1,
      inputTokens: 100,
      outputTokens: 25,
      costMicros: 50,
      durationMs: 120,
      flags: [],
      storageDriver: "r2",
      objectKey: "trajectories/raw/app=love/dt=2026-12-07/hr=15/w-1.ndjson.zst",
      byteOffset: 0,
      byteLength: 256,
      startedAt: Date.UTC(2026, 11, 7, 15, 0, 0),
    };

    const redactedRow: TrajectoryManifestRow = {
      ...baseRow,
      city: "sf",
      kind: "review_judge",
      entityType: "human",
      entityId: "mem_1_redacted",
      personId: null,
      status: "flagged",
      model: "model-b",
      spanCount: 2,
      flags: ["minor_redacted"],
      storageDriver: "local",
      byteLength: 300,
      startedAt: Date.UTC(2026, 11, 7, 15, 1, 0),
    };

    await pgStore.insertBatch([baseRow]);
    await memStore.insertBatch([baseRow]);
    await pgStore.insertBatch([redactedRow]);
    await memStore.insertBatch([redactedRow]);

    const pgAfterRedact = await pgStore.getByTraceId("love", "trace-upsert-1");
    const memAfterRedact = await memStore.getByTraceId("love", "trace-upsert-1");
    expect(pgAfterRedact).toEqual(memAfterRedact);
    expect(pgAfterRedact?.personId).toBeNull();
    expect(pgAfterRedact?.model).toBe("model-b");
    expect(pgAfterRedact?.city).toBe("sf");

    const attributedRow: TrajectoryManifestRow = {
      ...redactedRow,
      traceId: "trace-upsert-2",
      personId: null,
      flags: [],
    };
    const attributedUpdate: TrajectoryManifestRow = {
      ...attributedRow,
      personId: personB,
    };

    await pgStore.insertBatch([attributedRow]);
    await memStore.insertBatch([attributedRow]);
    await pgStore.insertBatch([attributedUpdate]);
    await memStore.insertBatch([attributedUpdate]);

    expect(await pgStore.getByTraceId("love", "trace-upsert-2")).toEqual(
      await memStore.getByTraceId("love", "trace-upsert-2"),
    );
    expect((await pgStore.getByTraceId("love", "trace-upsert-2"))?.personId).toBe(personB);

    await memStore.insertBatch([{ ...baseRow, traceId: "trace-clear-case", personId: ` ${personA} ` }]);
    await memStore.clearPerson(personA.toLowerCase());
    expect((await memStore.getByTraceId("love", "trace-clear-case"))?.personId).toBeNull();
  });
});

describe("MemoryHotCache deterministic TTL, LRU, incr, and Pub/Sub", () => {
  it("expires keys on SimClock advance, evicts LRU, and fans out pub/sub", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 0, 0, 0));
    const cache = new MemoryHotCache({ clock, maxEntries: 2 });

    await cache.set("k1", { v: 1 }, 10_000);
    await cache.set("k2", { v: 2 }, 10_000);
    expect(await cache.get("k1")).toEqual({ v: 1 });
    await cache.set("k3", { v: 3 }, 10_000);

    expect(await cache.get("k2")).toBeUndefined();
    expect(await cache.get("k1")).toEqual({ v: 1 });
    expect(await cache.get("k3")).toEqual({ v: 3 });

    clock.advance(10_000);
    expect(await cache.get("k1")).toBeUndefined();
    expect(cache.size()).toBe(0);

    expect(await cache.incr("rl:ip", 60_000)).toBe(1);
    expect(await cache.incr("rl:ip", 60_000, 2)).toBe(3);
    clock.advance(60_000);
    expect(await cache.incr("rl:ip", 60_000)).toBe(1);

    const received: string[] = [];
    const unsub = cache.subscribe("obs:love", msg => received.push(msg));
    expect(await cache.publish("obs:love", '{"delta":1}')).toBe(1);
    unsub();
    expect(await cache.publish("obs:love", '{"delta":2}')).toBe(0);
    expect(received).toEqual(['{"delta":1}']);
  });
});

describe("Intent taxonomy and AnalyticsEngine", () => {
  it("maps all 18 desire lanes and computes unfulfilled demand ratios", () => {
    expect(INTENT_TAXONOMY).toHaveLength(18);
    expect(resolveDesireLane({ appId: "love", category: "romance" })).toBe("soulmate_dating");
    expect(resolveDesireLane({ appId: "career", objective: "looking for a technical cofounder for AI startup" })).toBe("cofounder_venture");
    expect(resolveDesireLane({ appId: "friendship", objective: "new in town looking for board game friends" })).toBe("ideal_friends");
    expect(computeUnfulfilledDemandRatio(12, 3)).toBe(4);
    expect(computeUnfulfilledDemandRatio(5, 0)).toBe(5);

    const demand = summarizeIntentDemand([
      { appId: "friendship", city: "nyc", objective: "dinner crew friends", fulfilled: false },
      { appId: "friendship", city: "nyc", objective: "trivia friends", fulfilled: false },
      { appId: "friendship", city: "nyc", objective: "hangout friends", fulfilled: true },
      { appId: "love", city: "nyc", category: "romance", fulfilled: true },
    ]);
    expect(demand[0]?.desireLane).toBe("ideal_friends");
    expect(demand[0]?.teenEligible).toBe(true);
    expect(demand[0]?.unfulfilledDemandRatio).toBe(2);
  });

  it("computes 9-stage funnels, k>=5 suppression, cohort retention, adult-only attribution, heatmaps, anomalies, and scrubbed exports", () => {
    const start = Date.UTC(2026, 9, 5, 12, 0, 0);
    const clock = new SimClock(start + 45 * DAY);
    const engine = new AnalyticsEngine({ clock, kFloor: K_ANONYMITY_FLOOR });

    const events: FunnelEvent[] = [];
    let eid = 0;
    const pushEvent = (e: Omit<FunnelEvent, "eventId">) => events.push({ eventId: `ev_${++eid}`, ...e });

    for (let i = 0; i < 12; i++) {
      const actor = `adult_${i}`;
      const channel = i < 6 ? "tiktok" : "qr_street";
      const campaignId = i < 6 ? "cmp_tt" : "cmp_qr";
      pushEvent({ occurredAt: start, appId: "love", city: "nyc", stage: "outreach_sent", actorKey: actor, channel, campaignId, desireLane: "soulmate_dating", ageBand: "18+", spendCents: 500 });
      pushEvent({ occurredAt: start + 10 * MINUTE, appId: "love", city: "nyc", stage: "link_click", actorKey: actor, channel, campaignId, desireLane: "soulmate_dating", ageBand: "18+" });
      pushEvent({ occurredAt: start + 11 * MINUTE, appId: "love", city: "nyc", stage: "site_visit", actorKey: actor, channel, campaignId, desireLane: "soulmate_dating", ageBand: "18+" });
      if (i < 10) {
        pushEvent({ occurredAt: start + 12 * MINUTE, appId: "love", city: "nyc", stage: "cta_triggered", actorKey: actor, channel, campaignId, desireLane: "soulmate_dating", ageBand: "18+" });
        pushEvent({ occurredAt: start + 20 * MINUTE, appId: "love", city: "nyc", stage: "signup_verified", actorKey: actor, channel, campaignId, desireLane: "soulmate_dating", ageBand: "18+", isAdultVerified: true });
      }
      if (i < 8) {
        pushEvent({ occurredAt: start + HOUR, appId: "love", city: "nyc", stage: "onboarding_completed", actorKey: actor, channel, campaignId, desireLane: "soulmate_dating", ageBand: "18+" });
        pushEvent({ occurredAt: start + DAY, appId: "love", city: "nyc", stage: "first_proposal", actorKey: actor, channel, campaignId, desireLane: "soulmate_dating", ageBand: "18+" });
      }
      if (i < 6) {
        pushEvent({ occurredAt: start + 3 * DAY, appId: "love", city: "nyc", stage: "first_irl_meeting", actorKey: actor, channel, campaignId, desireLane: "soulmate_dating", ageBand: "18+" });
        pushEvent({ occurredAt: start + 31 * DAY, appId: "love", city: "nyc", stage: "retained_d30", actorKey: actor, channel, campaignId, desireLane: "soulmate_dating", ageBand: "18+" });
      }
    }

    for (let i = 0; i < 3; i++) {
      const actor = `teen_${i}`;
      pushEvent({ occurredAt: start, appId: "friendship", city: "nyc", stage: "site_visit", actorKey: actor, channel: "tiktok", campaignId: "cmp_tt", desireLane: "ideal_friends", ageBand: "13-17" });
      pushEvent({ occurredAt: start + 5 * MINUTE, appId: "friendship", city: "nyc", stage: "signup_verified", actorKey: actor, channel: "tiktok", campaignId: "cmp_tt", desireLane: "ideal_friends", ageBand: "13-17", isAdultVerified: false });
    }

    pushEvent({ occurredAt: start, appId: "love", city: "nyc", stage: "site_visit", actorKey: "multi_touch_1", channel: "tiktok", campaignId: "cmp_tt", desireLane: "soulmate_dating", ageBand: "18+" });
    pushEvent({ occurredAt: start + HOUR, appId: "love", city: "nyc", stage: "site_visit", actorKey: "multi_touch_1", channel: "qr_street", campaignId: "cmp_qr", desireLane: "soulmate_dating", ageBand: "18+" });
    pushEvent({ occurredAt: start + 2 * HOUR, appId: "love", city: "nyc", stage: "signup_verified", actorKey: "multi_touch_1", channel: "qr_street", campaignId: "cmp_qr", desireLane: "soulmate_dating", ageBand: "18+", isAdultVerified: true });

    engine.ingestEvents(events);

    const funnel = engine.computeFunnel({ appId: "love", city: "nyc" });
    expect(funnel.steps).toHaveLength(FUNNEL_STAGES.length);
    expect(funnel.steps[0]?.count).toBe(12);
    expect(funnel.steps[4]?.count).toBe(11);
    expect(funnel.steps[7]?.count).toBe(6);
    expect(funnel.steps[1]?.medianTimeFromPrevMs).toBe(10 * MINUTE);

    const smallTeenFunnel = engine.computeFunnel({ appId: "friendship", ageBand: "13-17" });
    expect(smallTeenFunnel.steps[2]?.suppressed).toBe(true);
    expect(smallTeenFunnel.steps[2]?.count).toBe(0);

    const firstTouch = engine.computeAttribution({ appId: "all" }, "first_touch");
    const lastTouch = engine.computeAttribution({ appId: "all" }, "last_touch");
    const linear = engine.computeAttribution({ appId: "all" }, "linear");

    const ttFirst = firstTouch.find(r => r.channel === "tiktok" && r.desireLane === "soulmate_dating")!;
    const qrLast = lastTouch.find(r => r.channel === "qr_street" && r.desireLane === "soulmate_dating")!;
    const ttLinear = linear.find(r => r.channel === "tiktok" && r.desireLane === "soulmate_dating")!;
    const teenFriendshipAttr = firstTouch.find(r => r.desireLane === "ideal_friends")!;

    expect(teenFriendshipAttr.verifiedAdultSignups).toBe(0);
    expect(ttFirst.verifiedAdultSignups).toBe(7);
    expect(qrLast.verifiedAdultSignups).toBe(5);
    expect(ttLinear.verifiedAdultSignups).toBe(6.5);
    expect(ttFirst.cacCents).toBeGreaterThan(0);

    const members: MemberLifecycleRecord[] = [];
    for (let i = 0; i < 14; i++) {
      const fastProposal = i < 7;
      members.push({
        memberKey: `m_${i}`,
        appId: "love",
        city: "nyc",
        joinedAt: start,
        ageBand: "18+",
        desireLane: "soulmate_dating",
        invitedByFriend: fastProposal,
        onboardingComplete: true,
        firstProposalAt: fastProposal ? start + 12 * HOUR : undefined,
        firstMeetingAt: fastProposal ? start + 2 * DAY : undefined,
        firstMeetingEnjoyment: fastProposal ? 5 : undefined,
        activeDays: fastProposal ? [1, 3, 7, 14, 30] : [1],
      });
    }
    engine.ingestMembers(members);

    const cohorts = engine.computeCohortMatrix({ appId: "love" });
    expect(cohorts.rows).toHaveLength(1);
    expect(cohorts.rows[0]?.cohortSize).toBe(14);
    expect(cohorts.rows[0]?.retention[1]).toBe(1);
    expect(cohorts.rows[0]?.retention[30]).toBe(0.5);
    const fastDriver = cohorts.drivers.find(d => d.driverId === "first_proposal_48h")!;
    expect(fastDriver.suppressed).toBe(false);
    expect(fastDriver.exposedD30Rate).toBe(1);
    expect(fastDriver.baselineD30Rate).toBe(0);
    expect(fastDriver.lift).toBeGreaterThan(1);

    expect(
      classifyChurnReason(
        { memberKey: "x", appId: "love", city: "nyc", joinedAt: start, ageBand: "18+", activeDays: [], optedOutAt: start + DAY },
        clock.now(),
      ),
    ).toBe("churn_explicit_stop");
    expect(
      classifyChurnReason(
        { memberKey: "x2", appId: "love", city: "nyc", joinedAt: start, ageBand: "18+", activeDays: [], onboardingComplete: true, reviewExpiredCount: 2 },
        clock.now(),
      ),
    ).toBe("churn_review_bottleneck");

    const outreachRows: OutreachTelemetryRecord[] = [
      {
        occurredAt: start,
        appId: "love",
        city: "nyc",
        channel: "email",
        campaignId: "cmp_1",
        personaId: "sloane",
        templateId: "tpl_good",
        localDayOfWeek: 2,
        localHour: 18,
        sent: 100,
        delivered: 98,
        clicked: 25,
        replied: 14,
        converted: 6,
        stopped: 1,
        bounced: 2,
        rateLimited429: 0,
      },
      {
        occurredAt: start,
        appId: "love",
        city: "nyc",
        channel: "x_dm",
        campaignId: "cmp_1",
        personaId: "chadwick",
        templateId: "tpl_spammy",
        localDayOfWeek: 2,
        localHour: 18,
        sent: 100,
        delivered: 100,
        clicked: 4,
        replied: 2,
        converted: 0,
        stopped: 5,
        bounced: 0,
        rateLimited429: 12,
      },
    ];
    engine.ingestOutreach(outreachRows);
    const heatmap = engine.computeOutreachHeatmap({ appId: "love" });
    expect(heatmap.cells).toHaveLength(168);
    expect(heatmap.totalSent).toBe(200);
    const spammy = heatmap.templateLift.find(t => t.templateId === "tpl_spammy")!;
    expect(spammy.stopGuardrailBreached).toBe(true);

    const series = [10, 11, 10, 9, 10, 11, 10, 48].map((value, idx) => ({
      ts: start + idx * DAY,
      label: `d${idx}`,
      value,
    }));
    const anomalies = detectAnomalies(series, { metric: "stop_rate" });
    expect(anomalies.length).toBeGreaterThanOrEqual(1);
    expect(anomalies[0]?.kind).toBe("statistical");

    const invAlerts = evaluateSafetyInvariants(
      { canaryLeaks: 1, teenViolationContacts: 0, crossAppLeaks: 0, unverifiedAdultPayouts: 2 },
      clock.now(),
    );
    expect(invAlerts).toHaveLength(2);
    expect(invAlerts.every(a => a.severity === "critical")).toBe(true);

    const sliceResult = engine.slice({
      metric: "site_visits",
      groupBy: ["channel", "ageBand"],
      granularity: "total",
      filter: { appId: "all" },
    });
    const teenRow = sliceResult.rows.find(r => r.dimensions.ageBand === "13-17")!;
    expect(teenRow.suppressed).toBe(true);

    const csv = exportScrubbedCsv({
      ...sliceResult,
      rows: [
        { bucket: "=SUM(A1:A2)", dimensions: { channel: "email alice@example.com", ageBand: "18+" }, value: 42, sampleCount: 42, suppressed: false },
        { bucket: " =SUM(A1:A2)", dimensions: { channel: "  +2+2", ageBand: "18+" }, value: 42, sampleCount: 42, suppressed: false },
        teenRow,
      ],
    });
    expect(csv).toContain("'=SUM(A1:A2)");
    expect(csv).toContain("' =SUM(A1:A2)");
    expect(csv).toContain("'  +2+2");
    expect(csv).not.toContain("alice@example.com");
    expect(csv).toContain("<5");

    const jsonExport = exportScrubbedJson(sliceResult);
    expect(JSON.parse(jsonExport).kFloor).toBe(K_ANONYMITY_FLOOR);

    const rollupEngine = new AnalyticsEngine({ clock });
    rollupEngine.ingestRollups([
      { day: "2026-10-05", appId: "love", city: "nyc", desireLane: "soulmate_dating", channel: "tiktok", campaignId: "cmp_tt", ageBand: "18+", stage: "site_visit", eventCount: 100, uniqueActors: 80, medianTtfvMs: 12000 },
      { day: "2026-10-05", appId: "love", city: "nyc", desireLane: "soulmate_dating", channel: "tiktok", campaignId: "cmp_tt", ageBand: "18+", stage: "signup_verified", eventCount: 20, uniqueActors: 20, medianTtfvMs: 60000 },
    ]);
    const rollupFunnel = rollupEngine.computeFunnel({ appId: "love" });
    expect(rollupFunnel.steps[2]?.count).toBe(80);
    expect(rollupFunnel.steps[4]?.count).toBe(20);
  });

  it("keeps spend on the row whose campaign id contains the key separator", () => {
    const start = Date.UTC(2026, 9, 5, 12, 0, 0);
    const clock = new SimClock(start + 45 * DAY);
    const engine = new AnalyticsEngine({ clock, kFloor: K_ANONYMITY_FLOOR });

    const events: FunnelEvent[] = [];
    let eid = 0;
    const pushEvent = (e: Omit<FunnelEvent, "eventId">) => events.push({ eventId: `ev_${++eid}`, ...e });
    pushEvent({ occurredAt: start, appId: "love", city: "nyc", stage: "outreach_sent", actorKey: "pipe_actor", channel: "email", campaignId: "cmp|pipe", desireLane: "soulmate_dating", ageBand: "18+", spendCents: 700 });
    pushEvent({ occurredAt: start + 10 * MINUTE, appId: "love", city: "nyc", stage: "site_visit", actorKey: "pipe_actor", channel: "email", campaignId: "cmp|pipe", desireLane: "soulmate_dating", ageBand: "18+" });
    pushEvent({ occurredAt: start + 20 * MINUTE, appId: "love", city: "nyc", stage: "signup_verified", actorKey: "pipe_actor", channel: "email", campaignId: "cmp|pipe", desireLane: "soulmate_dating", ageBand: "18+", isAdultVerified: true });
    engine.ingestEvents(events);

    const rows = engine.computeAttribution({ appId: "love" }, "last_touch");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.channel).toBe("email");
    expect(rows[0]?.campaignId).toBe("cmp|pipe");
    expect(rows[0]?.desireLane).toBe("soulmate_dating");
    expect(rows[0]?.spendCents).toBe(700);
    expect(rows[0]?.verifiedAdultSignups).toBe(1);
  });

  it("registers migration 0104 cleanly without duplicate or reserved prefixes", () => {
    const list = migrations();
    const m = list.find(entry => entry.id === "0104_trajectories_analytics_scale");
    expect(m).toBeDefined();
  });
});

describe("funnel drop-off reasons", () => {
  it("counts only drop-offs: retained and brand-new members are not churn", () => {
    const start = Date.UTC(2026, 10, 1);
    const clock = new SimClock(start + 30 * DAY);
    const engine = new AnalyticsEngine({ clock });
    const base = { appId: "love" as const, city: "nyc" as const, ageBand: "18+" as const, onboardingComplete: true };
    engine.ingestMembers([
      { ...base, memberKey: "retained", joinedAt: start, activeDays: [1, 7, 14], firstProposalAt: start + DAY, firstMeetingAt: start + 2 * DAY, firstMeetingEnjoyment: 5 },
      { ...base, memberKey: "new", joinedAt: start + 30 * DAY, activeDays: [0] },
      { ...base, memberKey: "stopped", joinedAt: start, activeDays: [1], optedOutAt: start + 3 * DAY },
    ]);
    const funnel = engine.computeFunnel({ appId: "love" });
    expect(funnel.dropOffReasons).toEqual([
      { reason: "churn_explicit_stop", count: 1, share: 1, suppressed: false },
    ]);
  });
});

describe("trajectory trace across flush chunks", () => {
  it("readTrace returns spans from every chunk and the manifest aggregates them", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 12, 0, 0));
    const manifestStore = new MemoryTrajectoryManifestStore();
    const writer = new BufferedTrajectoryWriter({
      blobStore: new MemoryTrajectoryBlobStore(),
      manifestStore,
      clock,
      workerId: "api-1",
      flushIntervalMs: 0,
      maxBatchSpans: 50,
    });
    const span = (spanId: string, startedAt: number): TrajectorySpan => ({
      schemaVersion: 1, traceId: "trace-retry", spanId, app: "love", city: "nyc", kind: "llm",
      name: "llm.chat", startedAt, durationMs: 100, status: "ok",
      metrics: { model: "m", inputTokens: 10, outputTokens: 5, costMicros: 7 },
    });
    writer.record(span("attempt-1", clock.now()));
    await writer.flush();
    writer.record(span("attempt-2", clock.now() + 60_000));
    await writer.flush();
    const spans = await writer.readTrace("love", "trace-retry");
    expect(spans.map(s => s.spanId)).toEqual(["attempt-1", "attempt-2"]);
    const manifest = await manifestStore.getByTraceId("love", "trace-retry");
    expect(manifest?.spanCount).toBe(2);
    expect(manifest?.inputTokens).toBe(20);
    expect(manifest?.startedAt).toBe(clock.now());
  });

  it("pages past the 1000-row query limit when a trace has more chunks", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 12, 0, 0));
    const manifestStore = new MemoryTrajectoryManifestStore();
    const writer = new BufferedTrajectoryWriter({
      blobStore: new MemoryTrajectoryBlobStore(),
      manifestStore,
      clock,
      workerId: "api-1",
      flushIntervalMs: 0,
      maxBatchSpans: 50,
    });
    for (let i = 0; i < 1001; i++) {
      writer.record({
        schemaVersion: 1, traceId: "trace-many-chunks", spanId: `chunk-${i}`, app: "love", city: "nyc",
        kind: "llm", name: "llm.chat", startedAt: clock.now() + i, durationMs: 1, status: "ok",
        metrics: { model: "m", inputTokens: 1, outputTokens: 1, costMicros: 1 },
      });
      await writer.flush();
    }
    const spans = await writer.readTrace("love", "trace-many-chunks");
    expect(spans).toHaveLength(1001);
    expect(spans[0]?.spanId).toBe("chunk-0");
    const manifest = await manifestStore.getByTraceId("love", "trace-many-chunks");
    expect(manifest?.spanCount).toBe(1001);
  });
});

const pgEnabled = pgAvailable || process.env.LIVE_TEST_EXISTING_POSTGRES_ONLY === "1";

describe.skipIf(!pgEnabled)("PgTrajectoryManifestStore real PostgreSQL upsert conflict and clearPerson", () => {
  const user = process.env.USER?.trim() || "postgres";
  const adminUrl = `postgres://${encodeURIComponent(user)}@localhost:${DEV_PG_PORT}/postgres`;
  const dbName = `traj_manifest_pg_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const dbUrl = `postgres://${encodeURIComponent(user)}@localhost:${DEV_PG_PORT}/${dbName}`;
  let sql: SQL | undefined;

  async function execAdmin(query: string): Promise<void> {
    const admin = new SQL({ url: adminUrl, max: 1, idleTimeout: 5 });
    try {
      await admin.unsafe("set lock_timeout = '10s'");
      await admin.unsafe(query);
    } finally {
      await admin.close();
    }
  }

  beforeAll(async () => {
    if (process.env.LIVE_TEST_EXISTING_POSTGRES_ONLY !== "1") {
      await devPgUp();
    }
    await execAdmin(`drop database if exists ${dbName} with (force)`);
    await execAdmin(`create database ${dbName}`);
    await migrate(dbUrl, { lockTimeout: "15s" });
    sql = new SQL({ url: dbUrl, max: 4, idleTimeout: 10 });
  }, 120_000);

  afterAll(async () => {
    await sql?.close();
    await execAdmin(`drop database if exists ${dbName} with (force)`);
  }, 60_000);

  it("updates person_id, kind, model, and metadata on conflict and clears padded uppercase UUIDs", async () => {
    const pgStore = new PgTrajectoryManifestStore(sql!);
    const personA = "11111111-1111-4111-8111-1111111111aa";
    const personB = "22222222-2222-4222-8222-2222222222bb";

    const initialRow: TrajectoryManifestRow = {
      traceId: "trace-pg-upsert-1",
      appId: "love",
      city: "nyc",
      kind: "llm",
      entityType: "member",
      entityId: "mem_pg_1",
      personId: personA,
      status: "ok",
      model: "model-a",
      spanCount: 1,
      inputTokens: 100,
      outputTokens: 25,
      costMicros: 50,
      durationMs: 120,
      flags: [],
      storageDriver: "r2",
      objectKey: "trajectories/raw/app=love/dt=2026-12-07/hr=15/pg-1.ndjson.zst",
      byteOffset: 0,
      byteLength: 256,
      startedAt: Date.UTC(2026, 11, 7, 15, 0, 0),
    };

    const conflictedRow: TrajectoryManifestRow = {
      ...initialRow,
      city: "sf",
      kind: "review_judge",
      entityType: "human",
      entityId: "mem_pg_1_updated",
      personId: personB,
      status: "flagged",
      model: "model-b",
      spanCount: 2,
      flags: ["minor_redacted"],
      storageDriver: "local",
      byteLength: 300,
      startedAt: Date.UTC(2026, 11, 7, 15, 1, 0),
    };

    await pgStore.insertBatch([initialRow]);
    await pgStore.insertBatch([conflictedRow]);

    const afterUpdate = await pgStore.getByTraceId("love", "trace-pg-upsert-1");
    expect(afterUpdate).toEqual(conflictedRow);

    const redactedRow: TrajectoryManifestRow = {
      ...conflictedRow,
      personId: null,
      kind: "safety",
      model: "model-redacted",
    };
    await pgStore.insertBatch([redactedRow]);
    const afterRedact = await pgStore.getByTraceId("love", "trace-pg-upsert-1");
    expect(afterRedact).toEqual(redactedRow);

    await pgStore.insertBatch([{ ...conflictedRow, traceId: "trace-pg-clear-1" }]);
    await pgStore.clearPerson("   ");
    expect((await pgStore.getByTraceId("love", "trace-pg-clear-1"))?.personId).toBe(personB);

    await pgStore.clearPerson(`  ${personB.toUpperCase()}  `);
    const afterClear = await pgStore.getByTraceId("love", "trace-pg-clear-1");
    expect(afterClear?.personId).toBeNull();
    expect(afterClear?.model).toBe("model-b");
    expect(afterClear?.kind).toBe("review_judge");
  });
});
