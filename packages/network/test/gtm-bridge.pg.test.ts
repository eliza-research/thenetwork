import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { SQL } from "@thenetwork/core/runtime/postgres";
import { DEV_PG_SERVER } from "../../db/dev-pg.ts";
import { migrate } from "../../db/migrate.ts";
import {
  bridgeContactDigest,
  GTM_BRIDGE_PATHS,
  signGtmBridgeHeaders,
} from "@thenetwork/core/svc/gtm-bridge";
import { keyedHash } from "@thenetwork/platform/phone";
import { signProxyHeaders } from "@thenetwork/platform/proxy";
import {
  handleGtmBridgeRequest,
  ingestGtmSuppressions,
  isBridgeDigestSuppressed,
  recordBridgeSuppressionDigest,
} from "../service/gtm-bridge.ts";
import { createBackend, loadConfig, type ServiceLike } from "../../../apps/backend/backend.ts";

const BASE_PG_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || `${DEV_PG_SERVER}/network`;
const BRIDGE_SECRET = "gtm-bridge-test-secret-0123456789abcdef0123456789";
const PROXY_SECRET = "proxy-test-secret-0123456789abcdef0123456789";
const HMAC_KEY = "shared-suppression-hmac-key-0123456789abcdef0123456789";
const PLATFORM_HASH_KEY = "private-platform-hash-key-0123456789abcdef0123456789";

async function canConnectPg(): Promise<boolean> {
  let sql: SQL | undefined;
  try {
    const u = new URL(BASE_PG_URL);
    u.pathname = "/postgres";
    sql = new SQL({ url: u.toString(), max: 1, connectionTimeout: 2 });
    await sql`select 1`;
    return true;
  } catch {
    return false;
  } finally {
    await sql?.end({ timeout: 1 }).catch(() => {});
  }
}

const pgAvailable = await canConnectPg();

describe.skipIf(!pgAvailable)("The Network <-> AutoGTM integration bridge (isolated Postgres)", () => {
  const dbName = `tn_gtm_bridge_${randomBytes(4).toString("hex")}`;
  let adminSql: SQL;
  let sql: SQL;
  const nowMs = Date.UTC(2026, 11, 19, 18, 0, 0);
  const nowS = Math.floor(nowMs / 1000);

  beforeAll(async () => {
    const adminUrl = new URL(BASE_PG_URL);
    adminUrl.pathname = "/postgres";
    adminSql = new SQL({ url: adminUrl.toString(), max: 2 });
    await adminSql.unsafe(`create database ${dbName}`);

    const dbUrl = new URL(BASE_PG_URL);
    dbUrl.pathname = `/${dbName}`;
    await migrate(dbUrl.toString());
    sql = new SQL({ url: dbUrl.toString(), max: 5 });
  }, 60_000);

  afterAll(async () => {
    await sql?.end({ timeout: 2 }).catch(() => {});
    if (adminSql) {
      await adminSql.unsafe(`drop database if exists ${dbName} with (force)`).catch(() => {});
      await adminSql.end({ timeout: 2 }).catch(() => {});
    }
  });

  function makeDeps(extraEnv: Record<string, string | undefined> = {}) {
    return {
      sql,
      env: {
        PLATFORM_ENV: "dev",
        GTM_BRIDGE_SECRET: BRIDGE_SECRET,
        PLATFORM_PROXY_SECRET: PROXY_SECRET,
        PLATFORM_HASH_KEY,
        ...extraEnv,
      },
      now: () => nowMs,
      phoneHash: (e164: string) => keyedHash(PLATFORM_HASH_KEY, `phone:${e164}`),
      recentSupplyGapSignals: () => [
        {
          appId: "love" as const,
          city: "nyc" as const,
          domain: "love" as const,
          tags: ["running", "coffee"],
          distinctAdults: 9,
          engagementCount: 12,
          observedAt: nowMs - 60_000,
        },
        {
          appId: "love" as const,
          city: "sf" as const,
          domain: "love" as const,
          tags: ["tiny"],
          distinctAdults: 3, // below k=5 floor -> must be omitted
          engagementCount: 3,
          observedAt: nowMs - 30_000,
        },
      ],
    };
  }

  test("enforces dedicated GTM_BRIDGE_SECRET HMAC replay-protected auth, rejects static Bearer by default, fails closed without secret, rejects staff tokens", async () => {
    const url = `http://api.example.test${GTM_BRIDGE_PATHS.supplyDeficits}`;

    // Missing secret -> 503 fail closed
    const noSecret = await handleGtmBridgeRequest(makeDeps({ GTM_BRIDGE_SECRET: undefined }), new Request(url));
    expect(noSecret.status).toBe(503);
    expect(await noSecret.json()).toMatchObject({ ok: false, error: "gtm_bridge_not_configured" });

    // Human staff token or wrong bearer -> 401
    const wrongBearer = await handleGtmBridgeRequest(
      makeDeps(),
      new Request(url, { headers: { authorization: "Bearer human-staff-token-0123456789abcdef0123456789" } }),
    );
    expect(wrongBearer.status).toBe(401);

    // Static Bearer GTM_BRIDGE_SECRET is REJECTED by default (HMAC required!)
    const staticBearerBlocked = await handleGtmBridgeRequest(
      makeDeps(),
      new Request(url, { headers: { authorization: `Bearer ${BRIDGE_SECRET}` } }),
    );
    expect(staticBearerBlocked.status).toBe(401);

    // Explicit dev-only test flag allows static Bearer in dev ONLY (never in production/staging!)
    const devBearer = await handleGtmBridgeRequest(
      makeDeps({ GTM_BRIDGE_ALLOW_STATIC_BEARER: "1" }),
      new Request(url, { headers: { authorization: `Bearer ${BRIDGE_SECRET}` } }),
    );
    expect(devBearer.status).toBe(200);
    expect(devBearer.headers.get("cache-control")).toBe("no-store");

    const prodBearerBlocked = await handleGtmBridgeRequest(
      makeDeps({ PLATFORM_ENV: "production", GTM_BRIDGE_ALLOW_STATIC_BEARER: "1" }),
      new Request(url, { headers: { authorization: `Bearer ${BRIDGE_SECRET}` } }),
    );
    expect(prodBearerBlocked.status).toBe(401);

    // Valid HMAC-signed headers -> 200
    const pathWithQuery = `${GTM_BRIDGE_PATHS.supplyDeficits}?city=nyc`;
    const hmacHeaders = signGtmBridgeHeaders(BRIDGE_SECRET, {
      method: "GET",
      path: pathWithQuery,
      id: "req-auth-1",
      body: "",
      nowS,
    });
    const goodHmac = await handleGtmBridgeRequest(
      makeDeps(),
      new Request(`http://api.example.test${pathWithQuery}`, { headers: hmacHeaders }),
    );
    expect(goodHmac.status).toBe(200);

    // Replaying the exact same HMAC request ID within the skew window -> 401 replayed
    const replayedHmac = await handleGtmBridgeRequest(
      makeDeps(),
      new Request(`http://api.example.test${pathWithQuery}`, { headers: hmacHeaders }),
    );
    expect(replayedHmac.status).toBe(401);
    expect(await replayedHmac.json()).toMatchObject({ ok: false, error: "replayed" });

    // Tampered query string fails HMAC even when Bearer header is also present
    const tamperedQuery = await handleGtmBridgeRequest(
      makeDeps(),
      new Request(`http://api.example.test${GTM_BRIDGE_PATHS.supplyDeficits}?city=sf`, {
        headers: { ...hmacHeaders, authorization: `Bearer ${BRIDGE_SECRET}` },
      }),
    );
    expect(tamperedQuery.status).toBe(401);
    expect(await tamperedQuery.json()).toMatchObject({ ok: false, error: "bad_signature" });

    // Stale timestamp (>60s skew) -> 401 stale
    const staleHeaders = signGtmBridgeHeaders(BRIDGE_SECRET, {
      method: "GET",
      path: pathWithQuery,
      id: "req-stale-1",
      body: "",
      nowS: nowS - 120,
    });
    const staleRes = await handleGtmBridgeRequest(
      makeDeps(),
      new Request(`http://api.example.test${pathWithQuery}`, { headers: staleHeaders }),
    );
    expect(staleRes.status).toBe(401);
    expect(await staleRes.json()).toMatchObject({ ok: false, error: "stale" });
  });

  test("backend publicFetch routes all /internal/gtm/* paths with body caps", async () => {
    const seen: string[] = [];
    const svc: ServiceLike = {
      fetch: async req => {
        seen.push(new URL(req.url).pathname);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      publicFetch: async () => new Response("pub", { status: 200 }),
      runtimes: new Map(),
      inboxTick: async () => {},
      purge: async () => {},
      close: async () => {},
    };
    const cfg = loadConfig({
      PLATFORM_ENV: "dev",
      DATABASE_URL: BASE_PG_URL,
      PLATFORM_HASH_KEY,
    });
    const backend = createBackend({
      svc,
      config: cfg,
      log: { info: () => {}, warn: () => {}, error: () => {} },
      ping: async () => true,
    });

    for (const p of Object.values(GTM_BRIDGE_PATHS)) {
      const res = await backend.publicFetch(new Request(`http://api.example.test${p}`, { method: "GET" }));
      expect(res.status, p).toBe(200);
    }
    expect(seen).toEqual(Object.values(GTM_BRIDGE_PATHS));

    // Oversized telemetry (>16 KiB) refused with 413 before reaching service
    const bigTel = await backend.publicFetch(
      new Request(`http://api.example.test${GTM_BRIDGE_PATHS.telemetry}`, {
        method: "POST",
        headers: { "content-length": String(20 * 1024) },
        body: "x",
      }),
    );
    expect(bigTel.status).toBe(413);
  });

  test("GET /internal/gtm/supply-deficits enforces k>=5 across love/friendship/career/ntwrk with zero matchmaker tickets", async () => {
    // Seed members across all 4 apps directly in Postgres (ExternalMatchmakerRunner is OFF; 0 sourcing tickets)
    const seedMember = async (
      appId: "love" | "friendship" | "career" | "ntwrk",
      id: string,
      city: string,
      age: number,
      opts: { gender?: "woman" | "man" | "nonbinary"; seeks?: "woman" | "man" | "nonbinary"; tag?: string; optedOut?: boolean; personId?: string } = {},
    ) => {
      await sql.begin(async tx => {
        await tx`select set_config('app.app_id', ${appId}, true), set_config('app.current_app', ${appId}, true)`;
        await tx`
          insert into network.members (app_id, id, person_id, name, home_city, account_status, opted_out, age)
          values (${appId}, ${id}, ${opts.personId ?? null}::uuid, ${id}, ${city}, 'active', ${opts.optedOut ?? false}, ${age})
        `;
        if (opts.gender) {
          await tx`
            insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status)
            values (${appId}, ${`${id}:g`}, ${id}, 'fact', ${opts.gender}, ${tx.array([`romance:is:${opts.gender}`], "TEXT")}, 'agent_private', 'said', 'confirmed')
          `;
        }
        if (opts.seeks) {
          await tx`
            insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status)
            values (${appId}, ${`${id}:s`}, ${id}, 'fact', ${opts.seeks}, ${tx.array([`romance:seeks:${opts.seeks}`], "TEXT")}, 'agent_private', 'said', 'confirmed')
          `;
        }
        if (opts.tag) {
          await tx`
            insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status)
            values (${appId}, ${`${id}:t`}, ${id}, 'interest', ${opts.tag}, ${tx.array([opts.tag], "TEXT")}, 'shareable', 'said', 'confirmed')
          `;
        }
      });
    };

    // NYC love: 8 men seeking women, 5 women seeking men, 2 nonbinary (<5 must be redacted!), 2 minors (must be excluded!), 1 opted out
    for (let i = 1; i <= 8; i++) {
      await seedMember("love", `love_m_${i}`, "nyc", 28, { gender: "man", seeks: "woman", tag: "running" });
    }
    for (let i = 1; i <= 5; i++) {
      await seedMember("love", `love_w_${i}`, "nyc", 27, { gender: "woman", seeks: "man", tag: "running" });
    }
    for (let i = 1; i <= 2; i++) {
      await seedMember("love", `love_nb_${i}`, "nyc", 26, { gender: "nonbinary", seeks: "woman", tag: "rare_tag" });
    }
    await seedMember("love", "love_minor_1", "nyc", 16, { gender: "woman", seeks: "man", tag: "running" });
    await seedMember("love", "love_opted_out", "nyc", 29, { gender: "man", seeks: "woman", optedOut: true });

    // SF love: only 4 adults (< k=5 floor -> entire cohort must be omitted!)
    for (let i = 1; i <= 4; i++) {
      await seedMember("love", `sf_love_${i}`, "sf", 30, { gender: "man", seeks: "woman" });
    }

    // NYC friendship: 6 adults
    for (let i = 1; i <= 6; i++) {
      await seedMember("friendship", `friend_${i}`, "nyc", 25, { tag: "board_games" });
    }

    // NYC career: 7 adults with work modes (6 jobs_seeking >= 5 emitted, 2 jobs_offering < 5 redacted!)
    for (let i = 1; i <= 7; i++) {
      const personId = randomUUID();
      await sql`
        insert into platform.people (id, lowest_age) values (${personId}::uuid, 31)
      `;
      await seedMember("career", `career_${i}`, "nyc", 31, { personId, tag: "ai_infra" });
      await sql`
        insert into platform.member_work_modes (person_id, jobs_seeking, jobs_offering, gigs_seeking, gigs_offering, cofounder_open)
        values (${personId}::uuid, ${i <= 6}, ${i <= 2}, false, false, false)
      `;
    }

    // NYC ntwrk: 5 adults
    for (let i = 1; i <= 5; i++) {
      await seedMember("ntwrk", `ntwrk_${i}`, "nyc", 30, { tag: "founders" });
    }

    // Attempting minK=1 must still clamp kFloor to 5!
    const path = `${GTM_BRIDGE_PATHS.supplyDeficits}?minK=1`;
    const res = await handleGtmBridgeRequest(
      makeDeps(),
      new Request(`http://api.example.test${path}`, {
        headers: signGtmBridgeHeaders(BRIDGE_SECRET, { method: "GET", path, id: "req-deficits", body: "", nowS }),
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.kFloor).toBe(5);

    // SF cohort (4 adults) MUST NOT appear!
    expect(body.deficits.some((d: any) => d.city === "sf")).toBe(false);

    // All 4 NYC apps appear cleanly even with 0 sourcing tickets!
    const byApp = Object.fromEntries(body.deficits.map((d: any) => [d.appId, d]));
    expect(Object.keys(byApp).sort()).toEqual(["career", "friendship", "love", "ntwrk"]);

    // Love cohort: 15 eligible adults (8m + 5w + 2nb; minors & opted_out excluded), nonbinary (<5) redacted!
    expect(byApp.love).toMatchObject({
      city: "nyc",
      appId: "love",
      desireLane: "soulmate_dating",
      activeAdults: 15,
      waitingAdults: 15,
      openTicketCount: 0,
      topTags: ["running"],
      loveBalance: {
        byGender: { man: 8, woman: 5 },
        bySeeking: { woman: 10, man: 5 },
        deficitSide: "woman",
        imbalanceRatio: 1.6,
      },
    });
    expect(byApp.love.loveBalance.byGender.nonbinary).toBeUndefined();
    expect(byApp.love.topTags).not.toContain("rare_tag");

    // Career cohort: jobsSeeking=6 emitted, jobsOffering=2 redacted!
    expect(byApp.career).toMatchObject({
      city: "nyc",
      appId: "career",
      desireLane: "career_outcomes",
      activeAdults: 7,
      careerModes: { jobsSeeking: 6 },
    });
    expect(byApp.career.careerModes.jobsOffering).toBeUndefined();

    // Supply gap signals also enforce k>=5 (NYC 9 emitted, SF 3 omitted)
    expect(body.supplyGapSignals).toHaveLength(1);
    expect(body.supplyGapSignals[0]).toMatchObject({ city: "nyc", distinctAdults: 9 });
  });

  test("bi-directional GET/POST /internal/gtm/suppressions syncs STOP digests without leaking raw PII or PLATFORM_HASH_KEY", async () => {
    const networkStopPhone = "+12125550141";
    const autogtmStopPhone = "+12125550142";
    const autogtmUnknownPhone = "+12125550143";
    const autogtmStopEmail = "OptOut.User+promo@googlemail.com";

    // Seed an existing platform person with autogtmStopPhone to verify platform.suppression propagation
    const knownPlatformHash = keyedHash(PLATFORM_HASH_KEY, `phone:${autogtmStopPhone}`);
    const knownPersonId = randomUUID();
    await sql`
      insert into platform.people (id, phone_hash, lowest_age) values (${knownPersonId}::uuid, ${knownPlatformHash}, 29)
    `;
    await sql`
      insert into platform.phone_identities (e164, person_id, verified_at, method)
      values (${autogtmStopPhone}, ${knownPersonId}::uuid, ${new Date(nowMs - 60_000)}, 'otp_sms')
    `;

    // 1. Network records a STOP for networkStopPhone (using shared HMAC key)
    const netEnv = { GTM_SUPPRESSION_HMAC_KEY: HMAC_KEY };
    const netDigest = await recordBridgeSuppressionDigest(sql, netEnv, {
      channel: "phone",
      rawContact: networkStopPhone,
      source: "network",
      reason: "stopped",
      permanent: true,
      phoneHash: keyedHash(PLATFORM_HASH_KEY, `phone:${networkStopPhone}`),
      atMs: nowMs - 10_000,
    });
    expect(netDigest).toBe(bridgeContactDigest("phone", networkStopPhone, HMAC_KEY)!.digest);

    // 2. AutoGTM pulls GET /internal/gtm/suppressions
    const getPath = `${GTM_BRIDGE_PATHS.suppressions}?limit=50`;
    const pullRes = await handleGtmBridgeRequest(
      makeDeps(netEnv),
      new Request(`http://api.example.test${getPath}`, {
        headers: signGtmBridgeHeaders(BRIDGE_SECRET, { method: "GET", path: getPath, id: "pull-1", body: "", nowS }),
      }),
    );
    expect(pullRes.status).toBe(200);
    const pullText = await pullRes.text();
    expect(pullText).not.toContain(networkStopPhone);
    expect(pullText).not.toContain(keyedHash(PLATFORM_HASH_KEY, `phone:${networkStopPhone}`));
    const pulled = JSON.parse(pullText);
    expect(pulled).toMatchObject({
      ok: true,
      digestScheme: "hmac-sha256",
      hasMore: false,
    });
    expect(pulled.items).toContainEqual(expect.objectContaining({
      digest: netDigest,
      channel: "phone",
      reason: "stopped",
      permanent: true,
      source: "network",
    }));

    // 3. AutoGTM pushes its own global STOP digests (known phone, unseen phone, and email)
    const knownPhoneDigest = bridgeContactDigest("phone", autogtmStopPhone, HMAC_KEY)!.digest;
    const unseenPhoneDigest = bridgeContactDigest("phone", autogtmUnknownPhone, HMAC_KEY)!.digest;
    const emailDigest = bridgeContactDigest("email", autogtmStopEmail, HMAC_KEY)!.digest;

    // Mismatched digestScheme must fail closed with 409!
    const badSchemeBody = JSON.stringify({
      digestScheme: "sha256",
      items: [{ digest: knownPhoneDigest, channel: "phone", reason: "stop", permanent: true }],
    });
    const mismatchRes = await handleGtmBridgeRequest(
      makeDeps(netEnv),
      new Request(`http://api.example.test${GTM_BRIDGE_PATHS.suppressions}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...signGtmBridgeHeaders(BRIDGE_SECRET, {
            method: "POST",
            path: GTM_BRIDGE_PATHS.suppressions,
            id: "push-bad-scheme",
            body: badSchemeBody,
            nowS,
          }),
        },
        body: badSchemeBody,
      }),
    );
    expect(mismatchRes.status).toBe(409);

    // Valid push succeeds and fences BOTH known platform.suppression AND unseen phone/email digests!
    const pushBody = JSON.stringify({
      digestScheme: "hmac-sha256",
      items: [
        { digest: knownPhoneDigest, channel: "phone", reason: "stop", permanent: true, at: new Date(nowMs).toISOString() },
        { digest: unseenPhoneDigest, channel: "phone", reason: "stop", permanent: true, at: new Date(nowMs).toISOString() },
        { digest: emailDigest, channel: "email", reason: "unsubscribe", permanent: true, at: new Date(nowMs).toISOString() },
      ],
    });
    const pushRes = await handleGtmBridgeRequest(
      makeDeps(netEnv),
      new Request(`http://api.example.test${GTM_BRIDGE_PATHS.suppressions}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...signGtmBridgeHeaders(BRIDGE_SECRET, {
            method: "POST",
            path: GTM_BRIDGE_PATHS.suppressions,
            id: "push-1",
            body: pushBody,
            nowS,
          }),
        },
        body: pushBody,
      }),
    );
    expect(pushRes.status).toBe(200);
    expect(await pushRes.json()).toEqual({
      ok: true,
      digestScheme: "hmac-sha256",
      accepted: 3,
      inserted: 3,
      retained: 0,
      matchedPlatformPhones: 1,
    });

    // Known phone now exists in platform.suppression under PLATFORM_HASH_KEY!
    const [supRow] = await sql<{ reason: string }[]>`
      select reason from platform.suppression where phone_hash = ${knownPlatformHash}
    `;
    expect(supRow?.reason).toBe("autogtm_stop");

    // Unseen phone AND canonicalized Gmail alias are IMMEDIATELY suppressed via bridge digest check!
    expect(await isBridgeDigestSuppressed(sql, netEnv, "phone", autogtmUnknownPhone, nowMs)).toBe(true);
    expect(await isBridgeDigestSuppressed(sql, netEnv, "email", "optoutuser@gmail.com", nowMs)).toBe(true);
    expect(await isBridgeDigestSuppressed(sql, netEnv, "phone", "+12125550199", nowMs)).toBe(false);

    // Re-pushing with permanent:false NEVER downgrades permanent:true!
    await recordBridgeSuppressionDigest(sql, netEnv, {
      channel: "phone",
      rawContact: autogtmUnknownPhone,
      source: "autogtm",
      reason: "expired",
      permanent: false,
      suppressUntilMs: nowMs + 1000,
      atMs: nowMs + 500,
    });
    const [permCheck] = await sql<{ permanent: boolean; reason: string }[]>`
      select permanent, reason from platform.gtm_suppression_digests where contact_digest = ${unseenPhoneDigest}
    `;
    expect(permCheck).toEqual({ permanent: true, reason: "stop" });
  });

  test("a later app opt-in resumes past this service's own STOP digest only", async () => {
    const netEnv = { GTM_SUPPRESSION_HMAC_KEY: HMAC_KEY };
    const stoppedPhone = "+12125550151";
    const autogtmPhone = "+12125550152";
    const erasedPhone = "+12125550153";
    const stopAt = nowMs - 10_000;
    const resumedAt = nowMs - 5_000;
    for (const [rawContact, source, reason] of [
      [stoppedPhone, "network", "stopped"],
      [autogtmPhone, "autogtm", "stopped"],
      [erasedPhone, "network", "deleted"],
    ] as const) {
      await recordBridgeSuppressionDigest(sql, netEnv, {
        channel: "phone", rawContact, source, reason, permanent: true, atMs: stopAt,
      });
    }
    // No opt-in, and an opt-in at the STOP instant, stay suppressed (cold outreach included).
    expect(await isBridgeDigestSuppressed(sql, netEnv, "phone", stoppedPhone, nowMs)).toBe(true);
    expect(await isBridgeDigestSuppressed(sql, netEnv, "phone", stoppedPhone, nowMs, stopAt)).toBe(true);
    // A strictly later opt-in resumes past the network STOP digest; the row stays.
    expect(await isBridgeDigestSuppressed(sql, netEnv, "phone", stoppedPhone, nowMs, resumedAt)).toBe(false);
    expect(await isBridgeDigestSuppressed(sql, netEnv, "phone", stoppedPhone, nowMs)).toBe(true);
    // AutoGTM rows and erased accounts suppress even after a later opt-in.
    expect(await isBridgeDigestSuppressed(sql, netEnv, "phone", autogtmPhone, nowMs, resumedAt)).toBe(true);
    expect(await isBridgeDigestSuppressed(sql, netEnv, "phone", erasedPhone, nowMs, resumedAt)).toBe(true);
    // A STOP after an erasure does not relabel the erased row as a resumable STOP.
    await recordBridgeSuppressionDigest(sql, netEnv, {
      channel: "phone", rawContact: erasedPhone, source: "network", reason: "stopped", permanent: true, atMs: nowMs - 1_000,
    });
    expect(await isBridgeDigestSuppressed(sql, netEnv, "phone", erasedPhone, nowMs, nowMs)).toBe(true);
  });

  test("merge order never downgrades an AutoGTM or deleted digest to a resumable STOP", async () => {
    const netEnv = { GTM_SUPPRESSION_HMAC_KEY: HMAC_KEY };
    const firstAt = nowMs - 10_000;
    const secondAt = nowMs - 5_000;
    const record = (phone: string, source: "network" | "autogtm", reason: string, atMs: number, permanent = true) =>
      recordBridgeSuppressionDigest(sql, netEnv, {
        channel: "phone", rawContact: phone, source, reason, permanent, atMs,
        ...(permanent ? {} : { suppressUntilMs: nowMs + 60_000 }),
      });
    const ingest = (phone: string, reason: string, atMs: number, permanent = true) =>
      ingestGtmSuppressions(sql, netEnv, {
        digestScheme: "hmac-sha256",
        items: [{
          digest: bridgeContactDigest("phone", phone, HMAC_KEY)!.digest,
          channel: "phone", reason, permanent, at: new Date(atMs).toISOString(),
        }],
      }, { nowMs });
    const rowFor = async (phone: string) => {
      const [row] = await sql<{ source: string; reason: string }[]>`
        select source, reason from platform.gtm_suppression_digests
        where contact_digest = ${bridgeContactDigest("phone", phone, HMAC_KEY)!.digest}`;
      return row;
    };
    // Each pair merges onto one digest; a strictly later opt-in must stay suppressed.
    const cases: Array<[string, () => Promise<unknown>, { source: string; reason: string }]> = [
      // Network STOP first, then AutoGTM ingest of the same digest.
      ["+12125550154", async () => { await record("+12125550154", "network", "stopped", firstAt); await ingest("+12125550154", "stop", secondAt); }, { source: "autogtm", reason: "stop" }],
      // AutoGTM first, then a network STOP must not relabel it resumable.
      ["+12125550155", async () => { await ingest("+12125550155", "stop", firstAt); await record("+12125550155", "network", "stopped", secondAt); }, { source: "autogtm", reason: "stopped" }],
      // Erasure after a STOP, and a STOP after an erasure, both keep deleted.
      ["+12125550156", async () => { await record("+12125550156", "network", "stopped", firstAt); await record("+12125550156", "network", "deleted", secondAt); }, { source: "network", reason: "deleted" }],
      ["+12125550157", async () => { await record("+12125550157", "network", "deleted", firstAt); await ingest("+12125550157", "stop", secondAt); }, { source: "autogtm", reason: "deleted" }],
      ["+12125550158", async () => { await ingest("+12125550158", "stop", firstAt); await record("+12125550158", "network", "deleted", secondAt); }, { source: "autogtm", reason: "deleted" }],
      ["+12125550159", async () => { await record("+12125550159", "network", "stopped", firstAt); await ingest("+12125550159", "deleted", secondAt); }, { source: "autogtm", reason: "deleted" }],
      ["+12125550160", async () => { await ingest("+12125550160", "deleted", firstAt); await record("+12125550160", "network", "stopped", secondAt); }, { source: "autogtm", reason: "deleted" }],
      // A non-permanent deleted record still promotes over a permanent STOP.
      ["+12125550161", async () => { await record("+12125550161", "network", "stopped", firstAt); await record("+12125550161", "network", "deleted", secondAt, false); }, { source: "network", reason: "deleted" }],
    ];
    for (const [phone, merge, expected] of cases) {
      await merge();
      expect(await rowFor(phone)).toEqual(expected);
      expect(await isBridgeDigestSuppressed(sql, netEnv, "phone", phone, nowMs, nowMs)).toBe(true);
    }
  });

  test("POST /internal/gtm/telemetry + GET /internal/gtm/attribution-summary enforce k>=5 rollups across SMS, MCP & Web", async () => {
    // 1. Simulate 6 forwarded edge telemetry events signed by Cloudflare Pages Worker (PLATFORM_PROXY_SECRET)
    const telPath = GTM_BRIDGE_PATHS.telemetry;
    for (let i = 0; i < 6; i++) {
      const payload = JSON.stringify({
        app: "love",
        event: "qr_scan",
        path: "/r/nyc-vid-a",
        utmSource: "tiktok",
        utmMedium: "short_video",
        utmCampaign: "nyc_love_q4",
        utmContent: "cold_open_cut_a",
        qrBatch: "nyc-vid-a",
        ts: nowMs - i * 1000,
      });
      const signed = await signProxyHeaders(PROXY_SECRET, {
        method: "POST",
        path: telPath,
        host: "slop.date",
        ip: "198.51.100.20",
        ts: nowS,
      });
      const res = await handleGtmBridgeRequest(
        makeDeps(),
        new Request(`http://api.example.test${telPath}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...signed },
          body: payload,
        }),
      );
      expect(res.status).toBe(204);
    }

    // Below-k telemetry bucket (3 events) must be redacted!
    for (let i = 0; i < 3; i++) {
      const payload = JSON.stringify({ app: "love", event: "cta_open_sms", cta: "messages", utmCampaign: "tiny_cut", ts: nowMs });
      const signed = await signProxyHeaders(PROXY_SECRET, {
        method: "POST",
        path: telPath,
        host: "slop.date",
        ip: "198.51.100.21",
        ts: nowS,
      });
      expect((await handleGtmBridgeRequest(
        makeDeps(),
        new Request(`http://api.example.test${telPath}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...signed },
          body: payload,
        }),
      )).status).toBe(204);
    }

    // 2. Seed signup_attribution: 6 SMS signups for nyc_love_q4/cold_open_cut_a + 3 tiny signups (<5)
    for (let i = 1; i <= 6; i++) {
      await sql`
        insert into platform.signup_attribution (
          app_id, member_id, is_adult_verified, utm_source, utm_medium, utm_campaign, utm_content, qr_code, entry_surface, attributed_at
        ) values (
          'love', ${`attr_sms_${i}`}, true, 'tiktok', 'short_video', 'nyc_love_q4', 'cold_open_cut_a', 'nyc-vid-a', 'sms', ${new Date(nowMs - i * 60_000)}
        )
      `;
    }
    for (let i = 1; i <= 3; i++) {
      await sql`
        insert into platform.signup_attribution (
          app_id, member_id, is_adult_verified, utm_campaign, entry_surface, attributed_at
        ) values (
          'love', ${`attr_tiny_${i}`}, true, 'tiny_cut', 'web', ${new Date(nowMs - i * 60_000)}
        )
      `;
    }

    // 3. Query GET /internal/gtm/attribution-summary (even with minK=2, must clamp to kFloor=5!)
    const attrPath = `${GTM_BRIDGE_PATHS.attributionSummary}?app=love&minK=2`;
    const summaryRes = await handleGtmBridgeRequest(
      makeDeps(),
      new Request(`http://api.example.test${attrPath}`, {
        headers: signGtmBridgeHeaders(BRIDGE_SECRET, { method: "GET", path: attrPath, id: "attr-1", body: "", nowS }),
      }),
    );
    expect(summaryRes.status).toBe(200);
    const summary = await summaryRes.json();
    expect(summary.ok).toBe(true);
    expect(summary.kFloor).toBe(5);
    expect(summary.signups).toHaveLength(1);
    expect(summary.signups[0]).toMatchObject({
      appId: "love",
      entrySurface: "sms",
      utmSource: "tiktok",
      utmMedium: "short_video",
      utmCampaign: "nyc_love_q4",
      utmContent: "cold_open_cut_a",
      qrCode: "nyc-vid-a",
      signups: 6,
      adultVerifiedSignups: 6,
    });
    expect(summary.funnelEvents).toHaveLength(1);
    expect(summary.funnelEvents[0]).toMatchObject({
      appId: "love",
      event: "qr_scan",
      utmSource: "tiktok",
      utmCampaign: "nyc_love_q4",
      utmContent: "cold_open_cut_a",
      qrBatch: "nyc-vid-a",
      count: 6,
    });
  });

  test("paging a batch of simultaneous STOPs delivers each suppression exactly once", async () => {
    const env = { GTM_SUPPRESSION_HMAC_KEY: HMAC_KEY };
    const expected = [];
    const atMs = nowMs + 60_000;
    for (const local of ["a", "b", "c"]) {
      expected.push(await recordBridgeSuppressionDigest(sql, env, {
        channel: "email", rawContact: local + "@example.org", source: "network", reason: "stopped",
        permanent: true, atMs,
      }));
    }
    const get = async (since: string) => {
      const path = GTM_BRIDGE_PATHS.suppressions + "?" + new URLSearchParams({ since, limit: "1", channel: "email" });
      const request = new Request("http://api.example.test" + path, {
        headers: signGtmBridgeHeaders(BRIDGE_SECRET, { method: "GET", path, id: randomUUID(), body: "", nowS }),
      });
      return handleGtmBridgeRequest(makeDeps(env), request);
    };
    let cursor = new Date(atMs - 1).toISOString();
    const received = [];
    for (let index = 0; index < expected.length; index++) {
      const response = await get(cursor);
      expect(response.status).toBe(200);
      const page = await response.json();
      expect(page.items).toHaveLength(1);
      expect(page.hasMore).toBe(index < expected.length - 1);
      received.push(page.items[0].digest);
      expect(page.nextCursor).not.toContain(page.items[0].digest);
      cursor = page.nextCursor;
    }
    expect(received.sort()).toEqual(expected.sort());
    expect(await (await get(cursor)).json()).toMatchObject({ items: [], hasMore: false });
    expect((await get(cursor + "~broken")).status).toBe(400);
  });

  test("suppressions fail closed in non-dev when GTM_SUPPRESSION_HMAC_KEY is missing or <32 bytes, RLS blocks unscoped reads, and telemetry cardinality is capped", async () => {
    const getPath = `${GTM_BRIDGE_PATHS.suppressions}?limit=10`;
    for (const badEnv of [
      { PLATFORM_ENV: "production", GTM_SUPPRESSION_HMAC_KEY: undefined },
      { PLATFORM_ENV: "staging", GTM_SUPPRESSION_HMAC_KEY: undefined },
      { PLATFORM_ENV: "production", GTM_SUPPRESSION_HMAC_KEY: "too-short-key" },
      { PLATFORM_ENV: "dev", GTM_SUPPRESSION_HMAC_KEY: "too-short-key" },
    ]) {
      const pullRes = await handleGtmBridgeRequest(
        makeDeps(badEnv),
        new Request(`http://api.example.test${getPath}`, {
          headers: signGtmBridgeHeaders(BRIDGE_SECRET, { method: "GET", path: getPath, id: randomUUID(), body: "", nowS }),
        }),
      );
      expect(pullRes.status).toBe(503);
      expect(await pullRes.json()).toEqual({ ok: false, error: "gtm_suppression_key_not_configured" });

      const pushBody = JSON.stringify({
        digestScheme: "sha256",
        items: [{ digest: "a".repeat(64), channel: "phone", reason: "stop", permanent: true }],
      });
      const pushRes = await handleGtmBridgeRequest(
        makeDeps(badEnv),
        new Request(`http://api.example.test${GTM_BRIDGE_PATHS.suppressions}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...signGtmBridgeHeaders(BRIDGE_SECRET, { method: "POST", path: GTM_BRIDGE_PATHS.suppressions, id: randomUUID(), body: pushBody, nowS }),
          },
          body: pushBody,
        }),
      );
      expect(pushRes.status).toBe(503);
      expect(await pushRes.json()).toEqual({ ok: false, error: "gtm_suppression_key_not_configured" });

      expect(await recordBridgeSuppressionDigest(sql, badEnv, {
        channel: "phone", rawContact: "+12125550999", source: "network", reason: "stopped", atMs: nowMs,
      })).toBeUndefined();
    }

    // 0137 RLS policies must NOT contain a bare `using (true)` bypass and must hide rows from unscoped network_service.
    const policies = await sql<{ tablename: string; policyname: string; qual: string | null }[]>`
      select tablename, policyname, qual
      from pg_policies
      where schemaname = 'platform' and tablename in ('gtm_suppression_digests', 'site_telemetry_daily')
    `;
    expect(policies.length).toBeGreaterThan(0);
    for (const pol of policies) {
      expect(pol.qual?.trim()).not.toBe("true");
    }
    const unscopedCount = await sql.begin(async tx => {
      await tx`set local role network_service`;
      const [row] = await tx<{ n: number }[]>`select count(*)::int as n from platform.gtm_suppression_digests`;
      return Number(row?.n ?? -1);
    });
    expect(unscopedCount).toBe(0);

    // Telemetry cardinality cap bounds distinct daily buckets per (day, app_id) into an __overflow__ bucket.
    const telPath = GTM_BRIDGE_PATHS.telemetry;
    const capDay = new Date(nowMs + 2 * 86_400_000).toISOString().slice(0, 10);
    const capNowMs = nowMs + 2 * 86_400_000;
    const capNowS = Math.floor(capNowMs / 1000);
    for (let i = 0; i < 8; i++) {
      const payload = JSON.stringify({
        app: "career",
        event: "page_view",
        utmSource: "spam",
        utmContent: `unique_cut_${i}`,
        ref: `ref_${i}`,
        ts: capNowMs,
      });
      const signed = await signProxyHeaders(PROXY_SECRET, {
        method: "POST",
        path: telPath,
        host: "peon.biz",
        ip: "198.51.100.30",
        ts: capNowS,
      });
      const res = await handleGtmBridgeRequest(
        { ...makeDeps(), now: () => capNowMs, maxTelemetryDailyBuckets: 3 },
        new Request(`http://api.example.test${telPath}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...signed },
          body: payload,
        }),
      );
      expect(res.status).toBe(204);
    }
    const [capCheck] = await sql<{ buckets: number; total: number }[]>`
      select count(*)::int as buckets, sum(event_count)::int as total
      from platform.site_telemetry_daily
      where app_id = 'career' and day = ${capDay}::date
    `;
    expect(capCheck!.buckets).toBeLessThanOrEqual(4);
    expect(capCheck!.total).toBe(8);
  });

});
